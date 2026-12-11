//! The login broker (ADE-86 M5 / S4, design §9.4) and pushed keys (§9.3).
//!
//! Read `koko_protocol::login_broker` for the shape. In short:
//!
//! * **Lender** (the machine the `broker` register names): [`LoginBroker::serve_borrow`] reads the harness'
//!   own login, seals the access token to the borrower and records a loan. [`run`] watches the credential
//!   and, when Claude rotates it, pushes the new token to every borrower (a Claude refresh revokes every
//!   outstanding token at once). It refreshes a Claude login close to expiry by running Claude itself, never
//!   by redeeming a refresh token.
//! * **Borrower**: a named account bound to the broker ([`LoginBroker::bind`]) gets its session's login from
//!   a [`Lease`]. The lease hands the drivers a [`LoginSource`]; the token lives in memory and in the
//!   harness process' environment only. A rejected login is borrowed again; the orchestrator resumes the
//!   session and sends the message once more (`orchestrator/login_borrow.rs`).
//! * **Moving the broker** ([`set_broker`]): the register changes, every member re-borrows from the new
//!   broker, and only then does the old broker sign out, because a sign-out revokes every loan.
//! * **A lender per agent** (0.27.3, `login.broker.per_kind.v1`): `broker.kind:<kind>` names an agent's own lender
//!   (with its choice in `broker.choice.kind:<kind>`); an agent without one follows `broker`. Every borrow, bind,
//!   rebind, push, usage read and refusal goes through [`LoginBroker::lender_for`], so each agent moves on its own.
//! * **Pushed keys** ([`push_secret`]): a stored key is sealed to each member and delivered with
//!   `peer.secrets.put`, or queued sealed in the outbox for a machine that is offline.
//!
//! Nothing here logs, traces, stores or returns a token. Loans record who borrowed what, never a credential.
//!
//! ## Security model & token exposure (`K-05`)
//!
//! - **Prefer independent native logins per machine.** Lending is strictly opt-in on both axes: the host machine must
//!   enable `allow.<machine>.logins` (default-deny outside `Scope::MACHINE_DEFAULT`) and each provider must set
//!   `providers.<kind>.allow_lending = true`. Choosing a broker never re-enables `logins`.
//! - **Bounded leases & revocation.** Every loan has a bounded lifetime capped at [`MAX_LOAN_TTL_SECS`] (8 hours), is
//!   rejected/pruned on expiry or peer pause/removal, and can be inventoried (`login.broker.status`) or revoked on
//!   demand (`login.broker.revoke`).
//! - **Spawned process & diagnostic exposure.** On a borrowing host, active session tokens live in process memory and
//!   are passed into the spawned harness environment (`CLAUDE_CODE_OAUTH_TOKEN` for Claude Code, app-server external auth
//!   payloads for Codex, or `omp` broker URL + bearer token for `omp`). Any local same-UID process or OS crash/proc
//!   inspection (e.g. `/proc/<pid>/environ`) capable of inspecting child process environments on the borrower can read an
//!   active token until the loan expires or is rotated/revoked; treat every borrowing host as trusted for active tokens
//!   and revoke immediately if a borrower is compromised.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::{DateTime, TimeZone, Utc};
use koko_drivers::login_lend::{self, LoginSource, RenewReason};
use koko_protocol::methods::*;
use koko_protocol::*;
use koko_store::{LoanRole, LoanRow, Store};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{Network, TARGET};
use crate::orchestrator::remote_delegation::{CallFailure, MemberView, RemoteHub};
use crate::state::AppState;
mod secrets;
pub use secrets::{deliver_secrets_put, push_secret, serve_secrets_put};

/// How often the broker looks at its own credentials and a borrower looks at the register.
const TICK: Duration = Duration::from_secs(30);
/// A Claude login within this long of expiring is refreshed (by Claude itself) while it has borrowers, at a
/// moment no borrower has a turn running: a Claude refresh revokes the token those turns run on.
const REFRESH_AHEAD_MS: i64 = 30 * 60 * 1000;
/// Within this long of expiring the refresh no longer waits for running turns: they would fail at expiry anyway.
const REFRESH_FORCED_MS: i64 = 3 * 60 * 1000;
/// A Codex login within this long of expiring is renewed by Codex itself while it has borrowers. Codex keeps
/// the old access token valid until it expires, so this never waits for running turns.
const CODEX_REFRESH_AHEAD_MS: i64 = 24 * 3600 * 1000;
/// After a refresh ahead of expiry failed, the next one waits this long (no harness run every tick).
const REFRESH_RETRY: Duration = Duration::from_secs(10 * 60);
/// A borrow refused for any reason but an offline lender is tried again in the background this often
/// (a send tries again at once).
const RETRY_REFUSED: Duration = Duration::from_secs(5 * 60);
/// Every this many ticks a member looks whether the lender now has the account an unmatched borrower wants.
const UNMATCHED_EVERY: u64 = 10;
/// A borrow never hands out a token that is about to die: below this, Claude refreshes first.
const HARD_EXPIRY_MS: i64 = 60 * 1000;
/// How long a move waits for the online members to re-borrow from the new broker.
const REBIND_WAIT: Duration = Duration::from_secs(45);
/// How long a member gets to answer `peer.login.status`.
const STATUS_WAIT: Duration = Duration::from_secs(5);
/// The port `omp auth-broker serve` listens on, on the broker's tailnet address.
const OMP_BROKER_PORT: u16 = 7878;

const BINDING_PREFIX: &str = "login_broker:bind:";
const UNMATCHED_PREFIX: &str = "login_broker:unmatched:";

fn binding_key(kind: ProviderKind, instance: &str) -> String {
    format!("{BINDING_PREFIX}{}:{instance}", kind.as_str())
}

/// A bound account the lender moved away from, whose account the new lender doesn't have: `{machine_id, email}`.
fn unmatched_key(kind: ProviderKind, instance: &str) -> String {
    format!("{UNMATCHED_PREFIX}{}:{instance}", kind.as_str())
}

/// `(kind, instance)` of a binding or unmatched key.
fn parse_account_key<'a>(prefix: &str, key: &'a str) -> Option<(ProviderKind, &'a str)> {
    let (kind, instance) = key.strip_prefix(prefix)?.split_once(':')?;
    Some((kind.parse().ok()?, instance))
}

fn same_email(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

/// Maximum lifetime of any borrowed credential loan (caps long-lived JWTs and tokenless brokers).
pub const MAX_LOAN_TTL_SECS: i64 = 8 * 3600;

/// Bound `token_expiry` (if any) to at most `now + MAX_LOAN_TTL_SECS`.
pub fn bound_loan_expiry(now: DateTime<Utc>, token_expiry: Option<DateTime<Utc>>) -> DateTime<Utc> {
    let cap = now + chrono::TimeDelta::seconds(MAX_LOAN_TTL_SECS);
    match token_expiry {
        Some(at) if at < cap => at,
        _ => cap,
    }
}

/// Bound to the loan, the two machines and the harness, so a sealed credential replayed under another
/// loan, from another sender or to another machine does not open.
pub fn login_context(loan_id: &str, from: &str, to: &str, provider: ProviderKind) -> Vec<u8> {
    format!("koko-login-v1\0{loan_id}\0{from}\0{to}\0{}", provider.as_str()).into_bytes()
}

fn seal_login(recipient_sealing_b64: &str, context: &[u8], login: &BorrowedLogin) -> anyhow::Result<String> {
    use anyhow::Context;
    let recipient: [u8; 32] = B64
        .decode(recipient_sealing_b64)
        .ok()
        .and_then(|raw| raw.try_into().ok())
        .context("the borrower's sealing key is not 32 bytes of base64")?;
    let plain = serde_json::to_vec(login)?;
    Ok(B64.encode(crate::secret_store::seal(&recipient, context, &plain)?))
}

fn open_login(keys: &super::keys::MachineKeys, context: &[u8], sealed_b64: &str) -> anyhow::Result<BorrowedLogin> {
    use anyhow::Context;
    let sealed = B64.decode(sealed_b64).context("the lent login is not base64")?;
    let plain = crate::secret_store::open(keys, context, &sealed)?;
    serde_json::from_slice(&plain).context("the lent login is unreadable")
}

fn fingerprint(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

fn login_token(login: &BorrowedLogin) -> &str {
    match login {
        BorrowedLogin::Claude { access_token, .. } | BorrowedLogin::Codex { access_token, .. } => access_token,
        BorrowedLogin::Omp { token, .. } => token,
    }
}

fn expiry_of(login: &BorrowedLogin) -> Option<DateTime<Utc>> {
    match login {
        BorrowedLogin::Claude { expires_at_ms: Some(ms), .. } => Utc.timestamp_millis_opt(*ms).single(),
        BorrowedLogin::Codex { access_token, .. } => {
            login_lend::codex_expires_at(access_token).and_then(|seconds| Utc.timestamp_opt(seconds, 0).single())
        }
        _ => None,
    }
}

/// Whether a retry of a failed borrow asks the lender again. Only a lender that was offline leaves a held, still
/// valid token in use; any refusal is asked again, so a lender that said no is never worked around.
fn renew_on_retry(state: &LeaseState) -> bool {
    !(state.login.is_some() && !expiring(state.expires_at) && matches!(state.last_error, Some(BrokerError::Offline(_))))
}

/// Whether a held login dies within the next minute: a session must not start on it.
fn expiring(expires_at: Option<DateTime<Utc>>) -> bool {
    expires_at.is_some_and(|at| at.timestamp_millis() < Utc::now().timestamp_millis() + HARD_EXPIRY_MS)
}

// ---- why a borrow did not work ----

/// The register, next to `broker`, that records the lender was chosen deliberately (0.27.2+):
/// `{ "machine_id": <the lender>, "via": "manual" | "always_on" }`. A `broker` without a matching
/// choice is a legacy lender (set before 0.27.2, or by an older daemon).
pub const CHOICE_REGISTER: &str = "broker.choice";

/// Which machine a failed borrow was asked of, and which machine asked. Named in every sentence, so a
/// person knows where to fix it ("kdi-vps doesn't let MacBook use its sign-ins …").
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parties {
    pub lender: String,
    pub here: String,
}

/// What went wrong asking the broker. [`BrokerError::message`] is the sentence a person reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrokerError {
    /// No `broker` register.
    NoBroker,
    /// This machine is the broker; it signs in locally.
    IsSelf,
    /// The broker's session is down.
    Offline(String),
    /// The broker has no sign-in for this harness (the text says what to do there).
    NotSignedIn(String),
    /// The broker runs a Koko without the login broker.
    Unsupported(String),
    /// The broker refused: `allow.<broker>.logins` is off for this machine.
    Refused(Parties),
    /// This machine is paused in the network, so no member serves it.
    Paused(Parties),
    /// The machine this one takes for the broker says it no longer is (the register moved, or the two
    /// machines have not synced yet).
    NotLender(Parties),
    /// The broker does not know this machine yet (membership has not synced there).
    UnknownMachine(Parties),
    /// A legacy lender that isn't always on: a new account does not bind to it. The text is the reason.
    NotForNew(String),
    /// The lender now lends a different account than the one this account is (another person's, or another
    /// login of the same person): it is never used.
    WrongAccount {
        parties: Parties,
        email: String,
    },
    /// The lender moved to a machine that has no sign-in for this account's email (or the email is unknown).
    Unmatched {
        parties: Parties,
        email: Option<String>,
    },
    /// This machine is not in a network now: it was removed, or the network is turned off here.
    Left,
    Failed(String),
}

impl BrokerError {
    /// The state a client shows for this error.
    pub fn state(&self) -> BrokerLoginState {
        match self {
            BrokerError::Offline(_) => BrokerLoginState::BrokerOffline,
            BrokerError::NotSignedIn(_) | BrokerError::WrongAccount { .. } | BrokerError::Unmatched { .. } => {
                BrokerLoginState::BrokerNotSignedIn
            }
            BrokerError::Unsupported(_) => BrokerLoginState::BrokerUnsupported,
            _ => BrokerLoginState::BrokerOffline,
        }
    }

    pub fn message(&self, kind: ProviderKind) -> String {
        let harness = kind.display_name();
        match self {
            BrokerError::NoBroker => format!(
                "{harness} uses another machine's sign-in, but no machine shares its sign-ins now. Choose one with Share this machine’s sign-ins in Settings → Accounts, or sign in here."
            ),
            BrokerError::IsSelf => format!("This machine shares its own sign-ins. Sign in to {harness} here."),
            BrokerError::Offline(name) => format!("{harness} signs in through {name}, which is offline · Sign in here instead"),
            BrokerError::NotSignedIn(detail) => detail.clone(),
            BrokerError::Unsupported(name) => {
                format!("{name} needs a newer Koko to share its {harness} sign-in. Update it from Settings → Machines.")
            }
            BrokerError::Refused(Parties { lender, here }) => format!(
                "{lender} doesn't let other machines use its sign-ins. Choose Share this machine’s sign-ins for {lender} in Settings → Accounts, or sign in on {here} instead."
            ),
            BrokerError::Paused(Parties { lender, here }) => format!(
                "{here} is paused, so {lender} won't share its sign-ins with it. Resume {here} in Settings → Machines, or sign in on {here} instead."
            ),
            BrokerError::NotLender(Parties { lender, here }) => format!(
                "{lender} no longer shares its sign-ins. Choose the machine that shares them in Settings → Accounts, or sign in on {here} instead."
            ),
            BrokerError::UnknownMachine(Parties { lender, here }) => format!(
                "{lender} doesn't know {here} yet. Wait a minute for your machines to sync and try again, or sign in on {here} instead."
            ),
            BrokerError::NotForNew(reason) => reason.clone(),
            BrokerError::WrongAccount { parties: Parties { lender, here }, email } => format!(
                "{lender} now shares a different {harness} account than {email}. Sign in to {email} on {lender}, or sign in on {here} instead."
            ),
            BrokerError::Unmatched { parties: Parties { lender, here }, email: Some(email) } => format!(
                "{lender} isn't signed in to {email}, so {here} can't use it through {lender}. Sign in to {email} on {lender}, or sign in on {here} instead."
            ),
            BrokerError::Unmatched { parties: Parties { lender, here }, email: None } => format!(
                "{lender} shares its sign-ins now, but Koko can't tell which of its {harness} accounts this one is. Sign in on {here} instead."
            ),
            BrokerError::Left => format!(
                "This machine is not connected to your other machines, so {harness} can't use their sign-ins. Sign in here instead."
            ),
            BrokerError::Failed(reason) => reason.clone(),
        }
    }

    fn lender(&self) -> Option<&str> {
        match self {
            BrokerError::Offline(name) | BrokerError::Unsupported(name) => Some(name),
            BrokerError::Refused(parties)
            | BrokerError::Paused(parties)
            | BrokerError::NotLender(parties)
            | BrokerError::UnknownMachine(parties)
            | BrokerError::WrongAccount { parties, .. }
            | BrokerError::Unmatched { parties, .. } => Some(&parties.lender),
            _ => None,
        }
    }

    fn problem_kind(&self) -> ProblemKind {
        match self {
            BrokerError::Offline(_) | BrokerError::Left => ProblemKind::Offline,
            BrokerError::NotSignedIn(_) | BrokerError::WrongAccount { .. } | BrokerError::Unmatched { .. } => ProblemKind::SignedOut,
            BrokerError::Unsupported(_) => ProblemKind::UpdateNeeded,
            BrokerError::IsSelf => ProblemKind::InvalidInput,
            BrokerError::Failed(_) => ProblemKind::Internal,
            BrokerError::NoBroker
            | BrokerError::Refused(_)
            | BrokerError::Paused(_)
            | BrokerError::NotLender(_)
            | BrokerError::UnknownMachine(_)
            | BrokerError::NotForNew(_) => ProblemKind::Permission,
        }
    }

    /// The `login_borrow` problem: the sentence as its hint, and "Sign in on <here> instead" as its action.
    pub fn problem(&self, kind: ProviderKind, here: &Borrower) -> Problem {
        let message = self.message(kind);
        let title = match self.lender() {
            Some(lender) => format!("Couldn't use {lender}'s sign-in"),
            None => "Couldn't use the shared sign-in".to_string(),
        };
        let mut params = json!({ "machine_id": here.machine_id, "provider": kind.as_str() });
        if let Some(instance) = &here.instance {
            params["instance"] = json!(instance);
        }
        let mut problem = Problem::new(self.problem_kind(), message.clone())
            .with_subject(LOGIN_BORROW_SUBJECT)
            .with_copy(title, message)
            .with_action(ProblemAction::new(SIGN_IN_HERE_ACTION, format!("Sign in on {} instead", here.name)).with_params(params));
        if matches!(self, BrokerError::Offline(_) | BrokerError::UnknownMachine(_)) {
            problem = problem.with_secondary(ProblemAction::retry("Try again"));
        }
        problem
    }

    /// This error as an RPC error carrying [`BrokerError::problem`].
    pub fn rpc_error(&self, kind: ProviderKind, here: &Borrower) -> RpcError {
        let code = match self.problem_kind() {
            ProblemKind::Permission => codes::FORBIDDEN,
            ProblemKind::InvalidInput => codes::INVALID_PARAMS,
            ProblemKind::Internal => codes::INTERNAL_ERROR,
            _ => codes::NOT_AVAILABLE,
        };
        RpcError::new(code, self.message(kind)).with_problem(&self.problem(kind, here))
    }

    /// Whether binding an account should stop here. An offline lender is not: the account borrows once it is back.
    fn refuses_binding(&self) -> bool {
        !matches!(self, BrokerError::Offline(_))
    }
}

/// The machine a borrow is for: the one to sign in on instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Borrower {
    pub machine_id: String,
    pub name: String,
    /// The local account bound to the lender, when there is one.
    pub instance: Option<String>,
}

/// A borrow that did not work, as an error a session start returns: its `Display` is the sentence, and
/// `crate::problem::typed` reads its [`Problem`] so the failed turn carries the `sign_in_here` action.
#[derive(Debug, Clone)]
pub struct BorrowRefusal {
    pub message: String,
    pub problem: Box<Problem>,
}

impl std::fmt::Display for BorrowRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for BorrowRefusal {}

/// What the lender says when it won't lend, so the borrower can tell which refusal it was.
const NOT_LENDER: &str = "not_lender";
const UNKNOWN_MACHINE: &str = "unknown_machine";
/// The subject of the refusal a lender sends when `machine:logins` is off for the caller (`peers.rs`).
pub const LOGINS_OFF: &str = "logins_off";

/// The borrower's reading of a lender's refusal. A 0.27.2+ lender names it with a problem subject; an older one
/// only with its code and text.
fn refusal_of(error: &RpcError, lender: &str, parties: impl Fn() -> Parties, paused_here: bool) -> BrokerError {
    let subject = error.problem().and_then(|problem| problem.subject);
    match (error.code, subject.as_deref()) {
        (_, Some(NOT_LENDER)) => BrokerError::NotLender(parties()),
        (_, Some(UNKNOWN_MACHINE)) => BrokerError::UnknownMachine(parties()),
        (codes::METHOD_NOT_FOUND, _) => BrokerError::Unsupported(lender.to_string()),
        (codes::FORBIDDEN, _) if paused_here => BrokerError::Paused(parties()),
        // An older lender refused a machine it doesn't know with the bare peer scope.
        (codes::FORBIDDEN, _) if error.message.contains("machine:peer") => BrokerError::UnknownMachine(parties()),
        (codes::FORBIDDEN, _) => BrokerError::Refused(parties()),
        (codes::NOT_AVAILABLE, _) if error.message.contains("is not the login broker") => BrokerError::NotLender(parties()),
        (codes::NOT_AVAILABLE, _) => BrokerError::NotSignedIn(error.message.clone()),
        _ => BrokerError::Failed(error.message.clone()),
    }
}

/// Whether a new setup may bind an account to the lender, and why not. A lender chosen deliberately (0.27.2+) is
/// always usable; a legacy one only while it is always on.
pub fn usable_for_new(name: &str, chosen: Option<LenderVia>, ratio: Option<f32>, is_self: bool) -> (bool, Option<String>) {
    if is_self || chosen.is_some() || ratio.is_some_and(|ratio| ratio >= crate::accounts_offers::ALWAYS_ON_RATIO) {
        return (true, None);
    }
    let why = match ratio {
        None => "Koko can't tell yet whether it stays on",
        Some(_) => "it isn't always on",
    };
    (
        false,
        Some(format!(
            "{name} shared its sign-ins before Koko 0.27.2, and {why}, so new machines sign in themselves. Choose a machine that stays on to share sign-ins."
        )),
    )
}

/// How the lender was chosen, from the `broker.choice` register: only when it names the current lender.
fn chosen_in(projection: &super::ops::Projection, lender: &str) -> Option<LenderVia> {
    choice_in(projection, CHOICE_REGISTER, lender)
}

fn choice_in(projection: &super::ops::Projection, register: &str, lender: &str) -> Option<LenderVia> {
    let value = &projection.register(register)?.value;
    if value.get("machine_id").and_then(Value::as_str) != Some(lender) {
        return None;
    }
    serde_json::from_value(value.get("via")?.clone()).ok()
}

/// The default lender: the member the `broker` register names.
fn default_lender(projection: &super::ops::Projection) -> Option<String> {
    projection.broker().filter(|id| projection.is_member(id)).map(str::to_string)
}

/// The agent's own lender (`broker.kind:<kind>`, 0.27.3+), when it is set and names a current member. One that names
/// a removed machine is ignored: the agent follows the default again.
fn own_lender(projection: &super::ops::Projection, kind: ProviderKind) -> Option<String> {
    if !broker_supports(kind) {
        return None;
    }
    let id = projection.register(&lender_register(kind))?.value.as_str()?;
    (!id.is_empty() && projection.is_member(id)).then(|| id.to_string())
}

/// The machine `kind` borrows its sign-in from: its own lender when one is set, else the default.
pub fn effective_lender(projection: &super::ops::Projection, kind: ProviderKind) -> Option<String> {
    own_lender(projection, kind).or_else(|| default_lender(projection))
}

/// How `kind`'s effective lender was chosen: from its own choice register when it has its own lender, else the default's.
fn chosen_for(projection: &super::ops::Projection, kind: Option<ProviderKind>, lender: &str) -> Option<LenderVia> {
    match kind.and_then(|kind| own_lender(projection, kind).map(|_| kind)) {
        Some(kind) => choice_in(projection, &lender_choice_register(kind), lender),
        None => chosen_in(projection, lender),
    }
}

// ---- borrower: leases ----

type LeaseKey = (ProviderKind, String);

#[derive(Default)]
struct LeaseState {
    /// The broker this lease borrowed from.
    broker: String,
    loan_id: Option<String>,
    generation: u32,
    login: Option<BorrowedLogin>,
    expires_at: Option<DateTime<Utc>>,
    last_error: Option<BrokerError>,
    /// When `last_error` happened, so a refusal is tried again in the background now and then.
    failed_at: Option<std::time::Instant>,
}

/// One borrowed login on this machine, shared by every session of the account.
pub struct Lease {
    kind: ProviderKind,
    /// The local named account that signs in through the broker.
    instance: String,
    /// The broker's account that is lent.
    account: String,
    state: Mutex<LeaseState>,
    /// Borrow and push do not interleave.
    gate: tokio::sync::Mutex<()>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What a session's driver asks for its credential.
struct LeaseSource {
    broker: Arc<LoginBroker>,
    lease: Arc<Lease>,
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

// ---- the service ----

/// Everything the login broker needs on one machine. Built with the hub, installed in the orchestrator
/// (the borrower side runs inside `spawn_session`) and reached by the RPC and peer handlers through it.
pub struct LoginBroker {
    hub: Arc<dyn RemoteHub>,
    network: Arc<Network>,
    store: Store,
    /// A borrowed account carries the lender account's email in its settings, so shared defaults and project
    /// choices (`accounts_shared`, by email) reach it and a lender never lends it another account.
    settings: crate::settings::SettingsStore,
    leases: Mutex<HashMap<LeaseKey, Arc<Lease>>>,
    /// Turns that already had one automatic recovery.
    recovered: Mutex<HashSet<Uuid>>,
    /// The broker refreshes one Claude login at a time.
    refresh_gate: tokio::sync::Mutex<()>,
    /// Serialize lender loan open/renewal writes against concurrent borrows/revokes.
    borrow_gate: tokio::sync::Mutex<()>,
    /// Fingerprint of the access token last seen per lent account, to notice a rotation.
    seen: Mutex<HashMap<(ProviderKind, String), [u8; 32]>>,
    /// The `omp auth-broker serve` this machine runs, once started.
    omp: tokio::sync::Mutex<Option<tokio::process::Child>>,
    /// A refresh ahead of expiry that failed, per lent account: the next waits [`REFRESH_RETRY`].
    refresh_failed: Mutex<HashMap<(ProviderKind, String), std::time::Instant>>,
    /// Worker ticks so far, to look for unmatched accounts every [`UNMATCHED_EVERY`].
    ticks: std::sync::atomic::AtomicU64,
}

impl LoginBroker {
    pub fn new(hub: Arc<dyn RemoteHub>, network: Arc<Network>, store: Store, settings: crate::settings::SettingsStore) -> Arc<Self> {
        Arc::new(Self {
            hub,
            network,
            store,
            settings,
            leases: Mutex::new(HashMap::new()),
            recovered: Mutex::new(HashSet::new()),
            refresh_gate: tokio::sync::Mutex::new(()),
            borrow_gate: tokio::sync::Mutex::new(()),
            seen: Mutex::new(HashMap::new()),
            omp: tokio::sync::Mutex::new(None),
            refresh_failed: Mutex::new(HashMap::new()),
            ticks: std::sync::atomic::AtomicU64::new(0),
        })
    }

    fn self_id(&self) -> String {
        self.hub.self_id()
    }

    /// This machine takes part in its network now: the network is on here and this machine is a current member.
    /// Borrowed logins are only used while it does.
    fn in_network(&self) -> bool {
        self.network.is_enabled() && self.network.membership().is_some_and(|membership| membership.self_is_member())
    }

    /// The default lender: the machine the `broker` register names, when it is a current member. Every agent without
    /// a lender of its own borrows from it; use [`LoginBroker::lender_for`] for one agent.
    pub fn broker_id(&self) -> Option<String> {
        let membership = self.network.membership()?;
        default_lender(&membership.projection())
    }

    /// The machine `kind` borrows its sign-in from (its own lender, else the default), when it is a current member.
    pub fn lender_for(&self, kind: ProviderKind) -> Option<String> {
        let membership = self.network.membership()?;
        effective_lender(&membership.projection(), kind)
    }

    /// This machine lends `kind` to the others.
    fn lends(&self, kind: ProviderKind) -> bool {
        self.lender_for(kind).as_deref() == Some(self.self_id().as_str())
    }

    /// This machine lends at least one agent's sign-in.
    fn lends_any(&self) -> bool {
        LENDABLE_KINDS.into_iter().any(|kind| self.lends(kind))
    }

    /// Whether lending is explicitly opted in for `kind` on this machine.
    fn provider_lending_allowed(&self, kind: ProviderKind) -> bool {
        self.settings.get().providers.get(&kind).is_some_and(|provider| provider.allow_lending)
    }

    fn member_name(&self, id: &str) -> String {
        self.hub
            .target(id)
            .map(|target| target.name)
            .or_else(|| (id == self.self_id()).then(|| self.hub.self_name()))
            .unwrap_or_else(|| "the machine that shares sign-ins".into())
    }

    // ---- bindings ----

    /// The broker account a local account signs in through, if it is bound.
    pub fn binding(&self, kind: ProviderKind, instance: &str) -> Option<String> {
        if instance == "default" || !login_lend_supports(kind) {
            return None;
        }
        self.store.meta_get(&binding_key(kind, instance)).ok().flatten().filter(|account| !account.is_empty())
    }

    fn set_binding(&self, kind: ProviderKind, instance: &str, account: Option<&str>) -> anyhow::Result<()> {
        self.store.meta_set(&binding_key(kind, instance), account.unwrap_or(""))
    }

    /// The email a local named account was last seen with: for a bound one, the lent account's.
    fn account_email(&self, kind: ProviderKind, instance: &str) -> Option<String> {
        let settings = self.settings.get();
        settings.providers.get(&kind)?.accounts.get(instance)?.email.clone().filter(|email| !email.trim().is_empty())
    }

    /// Give a bound account the lent account's email (and plan), so it is the same account as the lender's in
    /// shared defaults and project choices, and picking it as the default here names the right shared account.
    fn remember_email(&self, kind: ProviderKind, instance: &str, email: &str, plan: Option<&str>) {
        let email = email.trim().to_ascii_lowercase();
        if !crate::accounts_shared::has_identity(kind) || !email.contains('@') {
            return;
        }
        let written = self.settings.update(|current| {
            let account = current.providers.get(&kind)?.accounts.get(instance)?;
            let plan = plan.map(str::to_string).or_else(|| account.plan.clone());
            if account.email.as_deref() == Some(email.as_str()) && account.plan == plan {
                return None;
            }
            let mut next = current.clone();
            let account = next.providers.get_mut(&kind)?.accounts.get_mut(instance)?;
            account.email = Some(email.clone());
            account.plan = plan;
            Some((next, ()))
        });
        if let Err(error) = written {
            tracing::warn!(target: TARGET, %error, "could not record a borrowed account's email");
        }
    }

    /// Forget the email of an account that no longer borrows, when this machine has its own login of it: the
    /// shared account then maps to that login, not to the empty one.
    fn forget_email_if_owned(&self, kind: ProviderKind, instance: &str) {
        let Some(email) = self.account_email(kind, instance) else { return };
        let _ = self.settings.update(|current| {
            let provider = current.providers.get(&kind)?;
            let owned = provider.accounts.iter().any(|(id, account)| {
                id != instance
                    && account.email.as_deref().is_some_and(|other| same_email(other, &email))
                    && self.binding(kind, id).is_none()
            }) || crate::accounts_shared::terminal_email(&self.store, kind).is_some_and(|other| same_email(&other, &email));
            if !owned {
                return None;
            }
            let mut next = current.clone();
            next.providers.get_mut(&kind)?.accounts.get_mut(instance)?.email = None;
            Some((next, ()))
        });
    }

    fn clear_email(&self, kind: ProviderKind, instance: &str) {
        let _ = self.settings.update(|current| {
            current.providers.get(&kind)?.accounts.get(instance)?.email.as_ref()?;
            let mut next = current.clone();
            next.providers.get_mut(&kind)?.accounts.get_mut(instance)?.email = None;
            Some((next, ()))
        });
    }

    /// The account a moved lender has no sign-in for, when there is one: `(lender machine id, email)`.
    fn unmatched(&self, kind: ProviderKind, instance: &str) -> Option<(String, Option<String>)> {
        let text = self.store.meta_get(&unmatched_key(kind, instance)).ok().flatten().filter(|text| !text.is_empty())?;
        let value: Value = serde_json::from_str(&text).ok()?;
        let lender = value.get("machine_id")?.as_str()?.to_string();
        Some((lender, value.get("email").and_then(Value::as_str).map(str::to_string)))
    }

    fn set_unmatched(&self, kind: ProviderKind, instance: &str, lender: Option<(&str, Option<&str>)>) {
        let value = lender.map(|(machine_id, email)| json!({ "machine_id": machine_id, "email": email }).to_string()).unwrap_or_default();
        let _ = self.store.meta_set(&unmatched_key(kind, instance), &value);
    }

    fn lease_for(&self, kind: ProviderKind, instance: &str, account: &str) -> Arc<Lease> {
        let mut leases = lock(&self.leases);
        let stale = leases.get(&(kind, instance.to_string())).is_some_and(|lease| lease.account != account);
        if stale {
            leases.remove(&(kind, instance.to_string()));
        }
        leases
            .entry((kind, instance.to_string()))
            .or_insert_with(|| {
                Arc::new(Lease {
                    kind,
                    instance: instance.to_string(),
                    account: account.to_string(),
                    state: Mutex::new(LeaseState::default()),
                    gate: tokio::sync::Mutex::new(()),
                })
            })
            .clone()
    }

    /// The login source for a session of a bound account, borrowing now when the lease is empty.
    /// The error is the sentence to show ("Claude signs in through the VPS, which is offline · …").
    pub async fn acquire(self: &Arc<Self>, kind: ProviderKind, instance: &str, account: &str) -> Result<Arc<dyn LoginSource>, String> {
        self.acquire_or_problem(kind, instance, account).await.map_err(|refusal| refusal.message)
    }

    /// [`LoginBroker::acquire`] with the refusal's `login_borrow` problem, for a session start.
    pub async fn acquire_or_problem(
        self: &Arc<Self>,
        kind: ProviderKind,
        instance: &str,
        account: &str,
    ) -> Result<Arc<dyn LoginSource>, BorrowRefusal> {
        let refusal = |error: BrokerError| BorrowRefusal {
            message: error.message(kind),
            problem: Box::new(error.problem(kind, &self.borrower(Some(instance)))),
        };
        if !self.in_network() {
            return Err(refusal(BrokerError::Left));
        }
        let lease = self.lease_for(kind, instance, account);
        let (held, expired) = {
            let state = lock(&lease.state);
            (state.login.is_some(), expiring(state.expires_at))
        };
        if !held || expired {
            self.borrow(&lease, expired).await.map_err(refusal)?;
        }
        Ok(Arc::new(LeaseSource { broker: self.clone(), lease }))
    }

    /// This machine, as the one to sign in on instead.
    fn borrower(&self, instance: Option<&str>) -> Borrower {
        Borrower { machine_id: self.self_id(), name: self.hub.self_name(), instance: instance.map(str::to_string) }
    }

    fn parties(&self, lender: &str) -> Parties {
        Parties { lender: lender.to_string(), here: self.hub.self_name() }
    }

    /// Whether this machine is paused in its network: no member serves it then.
    fn paused_here(&self) -> bool {
        self.network.membership().is_some_and(|membership| membership.projection().entry(&self.self_id()).is_some_and(|entry| entry.paused))
    }

    // ---- the lender, as setup sees it ----

    /// The default lender and whether a new setup may borrow from it (`usable_for_new`, `reason`).
    pub fn lender_status(&self) -> Option<LenderStatus> {
        self.lender_status_for(None)
    }

    /// The effective lender of one agent (or the default, with `None`) and whether a new setup may borrow from it.
    pub fn lender_status_for(&self, kind: Option<ProviderKind>) -> Option<LenderStatus> {
        let membership = self.network.membership()?;
        let projection = membership.projection();
        let id = match kind {
            Some(kind) => effective_lender(&projection, kind)?,
            None => default_lender(&projection)?,
        };
        let me = self.self_id();
        let name = self.member_name(&id);
        let chosen = chosen_for(&projection, kind, &id);
        let ratio = (id != me).then(|| super::online::ratio(&self.store, &id, &me, Utc::now())).flatten();
        let always_on = if id == me { None } else { ratio.map(|ratio| ratio >= crate::accounts_offers::ALWAYS_ON_RATIO) };
        let (usable, reason) = usable_for_new(&name, chosen, ratio, id == me);
        Some(LenderStatus { machine_id: id, name, chosen, always_on, usable_for_new: usable, reason })
    }

    /// The effective lender of every lendable agent that has one.
    pub fn lenders_by_kind(&self) -> BTreeMap<ProviderKind, LenderStatus> {
        LENDABLE_KINDS.into_iter().filter_map(|kind| Some((kind, self.lender_status_for(Some(kind))?))).collect()
    }

    /// Every member, and whether "Share this machine's sign-ins" can pick it now.
    pub fn lender_candidates(&self) -> Vec<LenderCandidate> {
        let lender = self.broker_id();
        let me = self.self_id();
        let now = Utc::now();
        let mut candidates: Vec<LenderCandidate> = self
            .hub
            .members()
            .into_iter()
            .map(|member| {
                let online = member.is_self || member.status == "online";
                let paused = member.status == "paused";
                let supported = member.is_self || member.features.iter().any(|feature| feature == koko_protocol::features::LOGIN_BROKER_V1);
                let always_on = if member.is_self {
                    None
                } else {
                    super::online::ratio(&self.store, &member.id, &me, now).map(|ratio| ratio >= crate::accounts_offers::ALWAYS_ON_RATIO)
                };
                let reason = if paused {
                    Some(format!("{} is paused. Resume it in Settings → Machines first.", member.name))
                } else if !online {
                    Some(format!("{} is offline. Bring it online first.", member.name))
                } else if !supported {
                    Some(format!("{} needs a newer Koko to share its sign-ins. Update it from Settings → Machines.", member.name))
                } else {
                    None
                };
                LenderCandidate {
                    is_lender: lender.as_deref() == Some(member.id.as_str()),
                    machine_id: member.id,
                    name: member.name,
                    is_self: member.is_self,
                    online,
                    supported,
                    always_on,
                    can_share: reason.is_none(),
                    reason,
                }
            })
            .collect();
        candidates.sort_by(|a, b| b.is_self.cmp(&a.is_self).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        candidates
    }

    /// Ask the broker for the lease's login (`peer.login.borrow`) and keep it in memory. A lent login of another
    /// account than this one's email is refused ([`BrokerError::WrongAccount`]).
    async fn borrow(&self, lease: &Lease, renewing: bool) -> Result<BorrowedLogin, BrokerError> {
        self.borrow_as(lease, renewing, false).await
    }

    /// [`LoginBroker::borrow`]; with `adopt` (binding the account now) the account takes the lent account's email.
    async fn borrow_as(&self, lease: &Lease, renewing: bool, adopt: bool) -> Result<BorrowedLogin, BrokerError> {
        let _gate = lease.gate.lock().await;
        // Another session may have borrowed while this one waited; a renewal still goes to the broker.
        if !renewing {
            let mut state = lock(&lease.state);
            if let Some(login) = state.login.clone().filter(|_| !expiring(state.expires_at)) {
                state.last_error = None;
                state.failed_at = None;
                return Ok(login);
            }
        }
        let result = self.borrow_from_broker(lease, adopt).await;
        let mut state = lock(&lease.state);
        match &result {
            Ok(_) => {
                state.last_error = None;
                state.failed_at = None;
            }
            Err(error) => {
                state.last_error = Some(error.clone());
                state.failed_at = Some(std::time::Instant::now());
            }
        }
        result
    }

    /// The loan this machine already holds for the lease, from the store: after a restart the lease is empty, and
    /// borrowing under the same loan renews it instead of leaving the old one open on the lender.
    fn stored_loan(&self, lease: &Lease, broker_id: &str) -> Option<(String, u32)> {
        self.store
            .loans_open(LoanRole::Borrower)
            .unwrap_or_default()
            .into_iter()
            .find(|loan| {
                loan.peer == broker_id
                    && loan.provider == lease.kind
                    && loan.account == lease.account
                    && loan.local_instance.as_deref() == Some(lease.instance.as_str())
            })
            .map(|loan| (loan.loan_id, loan.generation))
    }

    async fn borrow_from_broker(&self, lease: &Lease, adopt: bool) -> Result<BorrowedLogin, BrokerError> {
        if !self.in_network() {
            return Err(BrokerError::Left);
        }
        let me = self.self_id();
        let broker_id = self.lender_for(lease.kind).ok_or(BrokerError::NoBroker)?;
        if broker_id == me {
            return Err(BrokerError::IsSelf);
        }
        let name = self.member_name(&broker_id);
        let stored = self.stored_loan(lease, &broker_id);
        let previous = {
            let state = lock(&lease.state);
            (state.broker == broker_id).then(|| state.loan_id.clone()).flatten()
        }
        .or_else(|| stored.as_ref().map(|(id, _)| id.clone()));
        let expected = if adopt { None } else { self.account_email(lease.kind, &lease.instance) };
        let params = PeerLoginBorrowParams { provider: lease.kind, account: lease.account.clone(), loan_id: previous.clone() };
        let value = match self.hub.call(&broker_id, PeerLoginBorrow::NAME, serde_json::to_value(&params).unwrap_or_default()).await {
            Ok(value) => value,
            Err(CallFailure::Offline(_) | CallFailure::Gone(_)) => return Err(BrokerError::Offline(name.clone())),
            Err(CallFailure::Remote(error)) => {
                if error.code == codes::NOT_FOUND
                    && error.problem().and_then(|problem| problem.subject).as_deref() != Some(UNKNOWN_MACHINE)
                    && let Some(stale_id) = previous.as_deref()
                {
                    let _ = self.store.loan_release(stale_id);
                    let mut state = lock(&lease.state);
                    if state.loan_id.as_deref() == Some(stale_id) {
                        state.loan_id = None;
                        state.generation = 0;
                        state.login = None;
                        state.expires_at = None;
                    }
                }
                return Err(refusal_of(&error, &name, || self.parties(&name), self.paused_here()));
            }
        };
        let result: PeerLoginBorrowResult = serde_json::from_value(value).map_err(|_| {
            BrokerError::Failed(format!("{name} answered with something Koko can't read. Update Koko on both machines, then try again."))
        })?;
        // Never another account than this one (nor an anonymous/unverified account when a specific email is expected):
        // the lender's account ids differ from machine to machine and change when the lender moves, the email does not.
        if let Some(want) = &expected {
            let matches = result.email.as_deref().is_some_and(|lent| same_email(want, lent));
            if !matches {
                let _ = self.hub.call(&broker_id, PeerLoginRelease::NAME, json!({ "loan_id": result.loan_id })).await;
                tracing::warn!(target: TARGET, provider = lease.kind.as_str(), "the lender did not match this account's email; not using it");
                return match &result.email {
                    Some(_) => Err(BrokerError::WrongAccount { parties: self.parties(&name), email: want.clone() }),
                    None => Err(BrokerError::Unmatched { parties: self.parties(&name), email: Some(want.clone()) }),
                };
            }
        }
        // Guard against concurrent leave/unbind while awaiting the peer RPC under `lease.gate`.
        if !self.in_network() {
            let _ = self.hub.call(&broker_id, PeerLoginRelease::NAME, json!({ "loan_id": result.loan_id })).await;
            return Err(BrokerError::Left);
        }
        if self.binding(lease.kind, &lease.instance).as_deref() != Some(lease.account.as_str()) {
            let _ = self.hub.call(&broker_id, PeerLoginRelease::NAME, json!({ "loan_id": result.loan_id })).await;
            return Err(BrokerError::NotLender(self.parties(&name)));
        }
        let membership = self.network.membership().ok_or(BrokerError::NoBroker)?;
        let login = open_login(&membership.keys(), &login_context(&result.loan_id, &broker_id, &me, lease.kind), &result.sealed)
            .map_err(|error| BrokerError::Failed(format!("The lent login could not be opened: {error:#}")))?;
        let expires_at = bound_loan_expiry(Utc::now(), result.expires_at.or_else(|| expiry_of(&login)));
        let stored_gen = stored.as_ref().filter(|(id, _)| *id == result.loan_id).map_or(0, |(_, g)| *g);
        let generation = {
            let mut state = lock(&lease.state);
            let generation = if state.loan_id.as_deref() == Some(result.loan_id.as_str()) {
                state.generation.max(stored_gen) + 1
            } else {
                stored_gen + 1
            };
            state.broker = broker_id.clone();
            state.loan_id = Some(result.loan_id.clone());
            state.generation = generation;
            state.login = Some(login.clone());
            state.expires_at = Some(expires_at);
            generation
        };
        let row = LoanRow {
            loan_id: result.loan_id.clone(),
            role: LoanRole::Borrower,
            peer: broker_id,
            provider: lease.kind,
            account: lease.account.clone(),
            local_instance: Some(lease.instance.clone()),
            generation,
            expires_at: Some(expires_at),
            last_pushed_at: None,
            last_error: None,
            created_at: Utc::now(),
        };
        if let Err(error) = self.store.loan_open(&row) {
            tracing::warn!(target: TARGET, %error, "could not record a borrowed login");
        }
        // Any other loan this account still holds (from before a restart, or from an earlier lender) is let go.
        for stale in self.store.loans_open(LoanRole::Borrower).unwrap_or_default().into_iter().filter(|loan| {
            loan.loan_id != result.loan_id && loan.provider == lease.kind && loan.local_instance.as_deref() == Some(lease.instance.as_str())
        }) {
            let _ = self.store.loan_release(&stale.loan_id);
            let _ =
                tokio::time::timeout(STATUS_WAIT, self.hub.call(&stale.peer, PeerLoginRelease::NAME, json!({ "loan_id": stale.loan_id })))
                    .await;
        }
        if let Some(email) = &result.email {
            self.remember_email(lease.kind, &lease.instance, email, result.plan.as_deref());
        }
        Ok(login)
    }

    /// A borrow that failed is tried again before a send is refused on it: the lender may be back, or may let this
    /// machine borrow now. Nothing happens when the last borrow worked.
    pub async fn retry_failed(&self, kind: ProviderKind, instance: &str) {
        let Some(account) = self.binding(kind, instance) else { return };
        let Some(lease) = lock(&self.leases).get(&(kind, instance.to_string())).cloned().filter(|lease| lease.account == account) else {
            return;
        };
        let (failed, renew) = {
            let state = lock(&lease.state);
            (state.last_error.is_some(), renew_on_retry(&state))
        };
        if failed {
            let _ = tokio::time::timeout(REBIND_WAIT, self.borrow(&lease, renew)).await;
        }
    }

    /// The worker's retry of failed borrows: at once when the lender that was offline is online again, and every
    /// [`RETRY_REFUSED`] for any other refusal. Both Claude and Codex recover without a push.
    async fn retry_failed_leases(&self) {
        let leases: Vec<Arc<Lease>> = lock(&self.leases).values().cloned().collect();
        for lease in leases {
            let lender_online = self.lender_for(lease.kind).is_some_and(|id| self.hub.target(&id).is_some_and(|target| target.online));
            let due = {
                let state = lock(&lease.state);
                match (&state.last_error, state.failed_at) {
                    (Some(BrokerError::Offline(_)), _) => lender_online,
                    (Some(BrokerError::Left | BrokerError::NoBroker | BrokerError::IsSelf), _) => false,
                    (Some(_), Some(at)) => at.elapsed() >= RETRY_REFUSED,
                    _ => false,
                }
            };
            if due && self.binding(lease.kind, &lease.instance).as_deref() == Some(lease.account.as_str()) {
                let renew = renew_on_retry(&lock(&lease.state));
                let _ = self.borrow(&lease, renew).await;
            }
        }
    }

    /// `peer.login.push` on the borrower: the broker rotated the credential of a loan this machine holds.
    /// Returns the (kind, local account) whose idle sessions should restart on the new token.
    pub async fn apply_push(&self, from: &str, params: PeerLoginPushParams) -> Result<(ProviderKind, String), RpcError> {
        let loan = self
            .store
            .loan_get(&params.loan_id)
            .map_err(RpcError::internal)?
            .filter(|loan| loan.role == LoanRole::Borrower && loan.peer == from && loan.provider == params.provider)
            .ok_or_else(|| RpcError::new(codes::NOT_FOUND, "this machine holds no such loan from that machine"))?;
        let now = Utc::now();
        if loan.expires_at.is_some_and(|at| at <= now) {
            let _ = self.store.loan_release(&params.loan_id);
            return Err(RpcError::new(codes::NOT_FOUND, "that loan has already expired"));
        }
        let instance = loan.local_instance.clone().unwrap_or_default();
        let lease = lock(&self.leases).get(&(params.provider, instance.clone())).cloned();
        let _gate = match &lease {
            Some(lease) => Some(lease.gate.lock().await),
            None => None,
        };
        let me = self.self_id();
        let membership = self.network.membership().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "no network"))?;
        let login = open_login(&membership.keys(), &login_context(&params.loan_id, from, &me, params.provider), &params.sealed)
            .map_err(|error| RpcError::invalid_params(format!("{error:#}")))?;
        if login.provider() != params.provider {
            return Err(RpcError::invalid_params("the pushed login is for another harness"));
        }
        let raw_expiry = params.expires_at.or_else(|| expiry_of(&login));
        if raw_expiry.is_some_and(|at| at <= now) {
            return Err(RpcError::invalid_params("the pushed login has already expired"));
        }
        let bounded_expiry = bound_loan_expiry(now, raw_expiry);
        if let Some(lease) = &lease {
            let mut state = lock(&lease.state);
            if state.loan_id.as_deref() == Some(params.loan_id.as_str()) {
                state.expires_at = Some(bounded_expiry);
                state.generation = state.generation.max(loan.generation) + 1;
                state.login = Some(login);
                state.last_error = None;
                state.failed_at = None;
            }
        }
        let _ = self.store.loan_pushed(&params.loan_id, now, Some(bounded_expiry), None);
        Ok((params.provider, instance))
    }

    /// The borrower's view of an account that signs in through the broker.
    pub fn account_view(&self, kind: ProviderKind, instance: &str) -> Option<AccountBroker> {
        let Some(account) = self.binding(kind, instance) else { return self.unmatched_view(kind, instance) };
        let broker_id = self.lender_for(kind);
        let (machine_id, machine_name) = match &broker_id {
            Some(id) => (id.clone(), self.member_name(id)),
            None => (String::new(), "the machine that shares sign-ins".into()),
        };
        let lease = lock(&self.leases).get(&(kind, instance.to_string())).cloned();
        let lender_online = broker_id.as_ref().is_some_and(|id| self.hub.target(id).is_some_and(|target| target.online));
        // "Offline" is only as true as the lender's presence: once it is back, the account reads as borrowing again
        // (the next session borrows, and the worker borrows at once).
        let error = lease
            .as_ref()
            .and_then(|lease| lock(&lease.state).last_error.clone())
            .filter(|error| !(matches!(error, BrokerError::Offline(_)) && lender_online));
        let held = lease.as_ref().is_some_and(|lease| lock(&lease.state).login.is_some());
        let (state, message) = match (&broker_id, error) {
            (None, _) => (BrokerLoginState::BrokerOffline, Some(BrokerError::NoBroker.message(kind))),
            (Some(id), _) if *id == self.self_id() => (BrokerLoginState::Lending, Some(BrokerError::IsSelf.message(kind))),
            (Some(_), Some(error)) => (error.state(), Some(error.message(kind))),
            (Some(id), None) if !held && self.hub.target(id).is_some_and(|target| !target.online) => {
                let error = BrokerError::Offline(machine_name.clone());
                (error.state(), Some(error.message(kind)))
            }
            (Some(_), None) => (BrokerLoginState::Borrowing, None),
        };
        Some(AccountBroker { machine_id, machine_name, broker_account: account, state, message })
    }

    /// An account whose lender moved to a machine without its sign-in: it reads as needing a sign-in, and says
    /// where to sign in.
    fn unmatched_view(&self, kind: ProviderKind, instance: &str) -> Option<AccountBroker> {
        let (lender, email) = self.unmatched(kind, instance)?;
        let name = self.member_name(&lender);
        let error = BrokerError::Unmatched { parties: self.parties(&name), email };
        Some(AccountBroker {
            machine_id: lender,
            machine_name: name,
            broker_account: String::new(),
            state: error.state(),
            message: Some(error.message(kind)),
        })
    }

    /// Borrow again now (the lent token was rejected): the broker may have rotated before its push arrived.
    pub async fn renew(&self, kind: ProviderKind, instance: &str, account: &str) -> Result<(), String> {
        let lease = self.lease_for(kind, instance, account);
        self.borrow(&lease, true).await.map(|_| ()).map_err(|error| error.message(kind))
    }

    /// A restart, as far as the borrower's memory goes: every lease is gone, the loans in the store are not.
    #[cfg(test)]
    pub fn forget_leases_for_test(&self) {
        lock(&self.leases).clear();
    }

    /// The last borrow's failure for a local account, as its sentence.
    #[cfg(test)]
    pub fn lease_error_for_test(&self, kind: ProviderKind, instance: &str) -> Option<String> {
        let lease = lock(&self.leases).get(&(kind, instance.to_string())).cloned()?;
        lock(&lease.state).last_error.as_ref().map(|error| error.message(kind))
    }

    // ---- recovery bookkeeping ----

    /// Whether this turn may still be recovered automatically; true once per turn.
    pub fn take_recovery(&self, turn_id: Uuid) -> bool {
        let mut recovered = lock(&self.recovered);
        if recovered.len() > 512 {
            recovered.clear();
        }
        recovered.insert(turn_id)
    }

    // ---- lender: what this machine can lend ----

    /// Signed-in accounts here that the broker could lend. Accounts that themselves sign in through a
    /// broker, or whose provider has not opted in to lending (`allow_lending`), are never lent on.
    pub async fn lendable(&self, state: &AppState) -> Vec<LendableAccount> {
        let mut lendable = Vec::new();
        // Only harnesses with an account sign-in: omp, OpenCode and pi have none to lend or borrow.
        for kind in [ProviderKind::ClaudeCode, ProviderKind::Codex] {
            if !self.provider_lending_allowed(kind) {
                continue;
            }
            let Ok(list) = crate::provider_accounts::list(state, AccountsListParams { kind: Some(kind), refresh: false }).await else {
                continue;
            };
            for account in list.accounts {
                if account.status != AccountStatus::SignedIn || self.binding(kind, &account.provider.instance).is_some() {
                    continue;
                }
                lendable.push(LendableAccount {
                    provider: kind,
                    account: account.provider.instance,
                    name: account.name,
                    email: account.identity.as_ref().and_then(|identity| identity.email.clone()),
                    plan: account.identity.as_ref().and_then(|identity| identity.plan.clone()),
                });
            }
        }
        lendable
    }

    /// Only the lender serves a borrow, and only when the provider has opted in (`allow_lending`).
    fn ensure_broker(&self, kind: ProviderKind) -> Result<(), RpcError> {
        if !self.lends(kind) {
            let name = self.hub.self_name();
            let message = format!(
                "{name} no longer shares its sign-ins. Choose the machine that shares them in Settings → Accounts, or sign in on this machine."
            );
            return Err(RpcError::new(codes::NOT_AVAILABLE, message.clone())
                .with_problem(&Problem::new(ProblemKind::Permission, message).with_subject(NOT_LENDER)));
        }
        if !self.provider_lending_allowed(kind) {
            let name = self.hub.self_name();
            let message = format!(
                "{} sign-in lending is not enabled on {name}. Enable lending for {} in Settings first.",
                kind.display_name(),
                kind.display_name()
            );
            return Err(RpcError::new(codes::FORBIDDEN, message.clone())
                .with_problem(&Problem::new(ProblemKind::Permission, message).with_subject(LOGINS_OFF)));
        }
        Ok(())
    }

    /// Read (and when it is about to die, refresh) the login of one of this machine's accounts.
    async fn lend(&self, state: &AppState, kind: ProviderKind, account: &str) -> Result<(BorrowedLogin, Option<String>, bool), RpcError> {
        if self.binding(kind, account).is_some() {
            return Err(RpcError::new(
                codes::NOT_AVAILABLE,
                "That account uses another machine's sign-in itself, so it can't be shared on.",
            ));
        }
        let unavailable = |text: String| RpcError::new(codes::NOT_AVAILABLE, text);
        let instance = ProviderInstance { kind, instance: account.to_string() };
        let name = self.hub.self_name();
        match kind {
            ProviderKind::ClaudeCode => {
                let context = crate::provider_accounts::context(state, &instance).map_err(|error| unavailable(error.to_string()))?;
                let not_signed_in = || unavailable(format!("Claude is not signed in on {name}. Sign in on {name} first."));
                let mut stored = login_lend::read_claude(&context).await.ok_or_else(not_signed_in)?;
                if claude_expires_within(&stored, HARD_EXPIRY_MS) {
                    let _gate = self.refresh_gate.lock().await;
                    // Another borrow may have refreshed while this one waited for the gate.
                    stored = login_lend::read_claude(&context).await.ok_or_else(not_signed_in)?;
                    if claude_expires_within(&stored, HARD_EXPIRY_MS) {
                        login_lend::refresh_claude(&context, context.binary.as_deref())
                            .await
                            .map_err(|reason| unavailable(format!("{reason} ({name})")))?;
                        stored = login_lend::read_claude(&context).await.ok_or_else(not_signed_in)?;
                    }
                }
                let login = BorrowedLogin::Claude { access_token: stored.access_token.clone(), expires_at_ms: stored.expires_at_ms };
                let rotated = self.record_seen(kind, account, &login);
                Ok((login, stored.plan, rotated))
            }
            ProviderKind::Codex => {
                let provider = state.settings.get().providers.get(&kind).cloned().unwrap_or_default();
                let env =
                    crate::provider_accounts::environment(&provider, kind, account).map_err(|error| unavailable(error.to_string()))?;
                let read = || login_lend::read_codex(&env).map_err(|reason| unavailable(format!("{reason} ({name})")));
                let mut stored = read()?;
                if codex_expires_within(&stored, HARD_EXPIRY_MS) {
                    // Codex renews its own login; Koko never redeems the refresh token.
                    let _gate = self.refresh_gate.lock().await;
                    stored = read()?;
                    if codex_expires_within(&stored, HARD_EXPIRY_MS) {
                        let _ = koko_drivers::codex::refresh_account_login(
                            state.settings.dir(),
                            provider.binary.clone().map(std::path::PathBuf::from).as_ref(),
                            &env,
                        )
                        .await;
                        stored = read()?;
                    }
                }
                if codex_expires_within(&stored, HARD_EXPIRY_MS) {
                    return Err(unavailable(format!(
                        "Codex's login on {name} has expired and couldn't renew. Use Codex on {name} once, or sign in again there, then try again."
                    )));
                }
                let plan = login_lend::codex_plan_label(stored.plan_type.as_deref());
                let login = BorrowedLogin::Codex {
                    access_token: stored.access_token,
                    account_id: stored.account_id,
                    plan_type: stored.plan_type,
                    id_token: stored.id_token,
                };
                let rotated = self.record_seen(kind, account, &login);
                Ok((login, plan, rotated))
            }
            ProviderKind::Omp => Ok((self.omp_login(state).await.map_err(unavailable)?, None, false)),
            other => Err(unavailable(format!("{} sign-ins are not lent. Push its key instead.", other.display_name()))),
        }
    }

    fn validate_borrow_access(
        &self,
        requester: &str,
        params: &PeerLoginBorrowParams,
        now: DateTime<Utc>,
    ) -> Result<(String, Option<LoanRow>), RpcError> {
        self.ensure_broker(params.provider)?;
        let membership = self.network.membership().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "no network"))?;
        let sealing_key = {
            let projection = membership.projection();
            let entry = projection.entry(requester).filter(|entry| entry.removed.is_none()).ok_or_else(|| {
                let message = format!(
                    "{} doesn't know that machine yet. Wait a minute for your machines to sync, then try again.",
                    self.hub.self_name()
                );
                RpcError::new(codes::NOT_FOUND, message.clone())
                    .with_problem(&Problem::new(ProblemKind::Permission, message).with_subject(UNKNOWN_MACHINE))
            })?;
            if entry.paused {
                return Err(RpcError::forbidden("this machine is paused"));
            }
            entry.descriptor.sealing_key.clone()
        };
        if !self.network.policy_scopes(requester).contains(&Scope::MachineLogins) {
            let name = self.hub.self_name();
            let caller = self.member_name(requester);
            let message = format!(
                "{name} doesn't let other machines, {caller} included, use its sign-ins. Choose Share this machine’s sign-ins for {name} in Settings → Accounts."
            );
            return Err(RpcError::new(codes::FORBIDDEN, message.clone())
                .with_problem(&Problem::new(ProblemKind::Permission, message).with_subject(LOGINS_OFF)));
        }
        let existing = match params.loan_id.as_deref() {
            None => None,
            Some(id) => {
                let Some((loan, released_at)) = self.store.loan_get_any(id).map_err(RpcError::internal)? else {
                    return Err(RpcError::not_found("loan"));
                };
                if loan.role != LoanRole::Lender
                    || loan.peer != requester
                    || loan.provider != params.provider
                    || loan.account != params.account
                {
                    return Err(RpcError::forbidden("loan does not belong to caller, provider, or account"));
                }
                if released_at.is_some() {
                    return Err(RpcError::new(codes::NOT_FOUND, "loan was revoked or released"));
                }
                if loan.expires_at.is_some_and(|at| at <= now) {
                    let _ = self.store.loan_release(&loan.loan_id);
                    return Err(RpcError::new(codes::NOT_FOUND, "loan has expired; request a new loan"));
                }
                Some(loan)
            }
        };
        Ok((sealing_key, existing))
    }

    /// `peer.login.borrow` on the broker.
    pub async fn serve_borrow(
        self: &Arc<Self>,
        state: &AppState,
        requester: &str,
        params: PeerLoginBorrowParams,
    ) -> Result<PeerLoginBorrowResult, RpcError> {
        if !broker_supports(params.provider) {
            return Err(RpcError::invalid_params(format!("{} sign-ins are not lent.", params.provider.display_name())));
        }
        {
            let _borrow_guard = self.borrow_gate.lock().await;
            self.validate_borrow_access(requester, &params, Utc::now())?;
        }
        let (login, plan, rotated) = self.lend(state, params.provider, &params.account).await?;
        let now = Utc::now();
        let token_expiry = expiry_of(&login);
        if token_expiry.is_some_and(|at| at <= now) {
            return Err(RpcError::new(codes::NOT_AVAILABLE, "the credential on the broker has expired"));
        }
        let expires_at = Some(bound_loan_expiry(now, token_expiry));
        let borrow_result = {
            // Re-verify authorization, peer state, and loan ownership under `borrow_gate` after `lend()` finishes
            // so concurrent revoke, opt-out, or prune operations cannot be overwritten by `loan_open`.
            let _borrow_guard = self.borrow_gate.lock().await;
            self.validate_borrow_access(requester, &params, now).and_then(|(sealing_key, existing)| {
                let loan_id = existing.as_ref().map(|loan| loan.loan_id.clone()).unwrap_or_else(|| Uuid::now_v7().to_string());
                let row = LoanRow {
                    loan_id: loan_id.clone(),
                    role: LoanRole::Lender,
                    peer: requester.to_string(),
                    provider: params.provider,
                    account: params.account.clone(),
                    local_instance: None,
                    generation: existing.map_or(1, |loan| loan.generation + 1),
                    expires_at,
                    last_pushed_at: None,
                    last_error: None,
                    created_at: now,
                };
                self.store.loan_open(&row).map_err(RpcError::internal)?;
                Ok((loan_id, sealing_key))
            })
        };
        let (loan_id, sealing_key) = match borrow_result {
            Ok(pair) => pair,
            Err(err) => {
                if params.provider == ProviderKind::Omp {
                    self.stop_omp_if_unused().await;
                }
                return Err(err);
            }
        };
        let sealed = seal_login(&sealing_key, &login_context(&loan_id, &self.self_id(), requester, params.provider), &login)
            .map_err(|error| RpcError::internal(format!("{error:#}")))?;
        tracing::info!(target: TARGET, machine = requester, provider = params.provider.as_str(), "lent a login");
        let email = self.lent_email(state, params.provider, &params.account).await;
        if rotated {
            let broker = Arc::clone(self);
            let state = state.clone();
            let provider = params.provider;
            let account = params.account;
            let requester = requester.to_string();
            tokio::spawn(async move {
                broker.push_rotation_excluding(&state, provider, &account, &login, Some(&requester)).await;
            });
        }
        Ok(PeerLoginBorrowResult { loan_id, sealed, expires_at, email, plan })
    }

    /// The email of one of this machine's accounts, so a borrower knows which account it borrowed: the one last
    /// seen, else a probe (cached for minutes).
    async fn lent_email(&self, state: &AppState, kind: ProviderKind, account: &str) -> Option<String> {
        let known = if account == "default" {
            crate::accounts_shared::terminal_email(&state.store, kind)
        } else {
            self.account_email(kind, account)
        };
        if known.is_some() {
            return known;
        }
        let instance = ProviderInstance { kind, instance: account.to_string() };
        let (_, identity) = state.account_identities.probe(state, &instance, false).await;
        identity.and_then(|identity| identity.email).map(|email| email.trim().to_ascii_lowercase())
    }

    /// Clear in-memory lease and release a borrower loan row under its `lease.gate`, if held.
    async fn release_borrower_lease(&self, state: &AppState, loan: &LoanRow) {
        if let Some(instance) = &loan.local_instance {
            let lease = lock(&self.leases).get(&(loan.provider, instance.clone())).cloned();
            let _gate = match &lease {
                Some(lease) => Some(lease.gate.lock().await),
                None => None,
            };
            let _ = self.store.loan_release(&loan.loan_id);
            if let Some(lease) = &lease {
                let mut lease_state = lock(&lease.state);
                if lease_state.loan_id.as_deref() == Some(loan.loan_id.as_str()) {
                    lease_state.loan_id = None;
                    lease_state.generation = 0;
                    lease_state.login = None;
                    lease_state.expires_at = None;
                    lock(&self.leases).remove(&(loan.provider, instance.clone()));
                }
            }
            state.orchestrator.end_login_sessions(loan.provider, instance, false).await;
        } else {
            let _ = self.store.loan_release(&loan.loan_id);
        }
    }

    /// `peer.login.release`. Handled symmetrically for lender loans (released by borrower) and borrower loans
    /// (revoked/pruned by lender) strictly matching `loan.peer == requester`.
    pub async fn serve_release(&self, state: &AppState, requester: &str, params: PeerLoginReleaseParams) -> Result<(), RpcError> {
        let Some(loan) = self.store.loan_get(&params.loan_id).map_err(RpcError::internal)? else {
            return Ok(());
        };
        if loan.peer != requester {
            return Ok(());
        }
        match loan.role {
            LoanRole::Lender => {
                {
                    let _borrow_guard = self.borrow_gate.lock().await;
                    if let Some(current) = self.store.loan_get(&params.loan_id).map_err(RpcError::internal)?
                        && current.role == LoanRole::Lender
                        && current.peer == requester
                    {
                        self.store.loan_release(&params.loan_id).map_err(RpcError::internal)?;
                    }
                }
                self.stop_omp_if_unused().await;
            }
            LoanRole::Borrower => {
                self.release_borrower_lease(state, &loan).await;
            }
        }
        Ok(())
    }

    /// `peer.login.status`.
    pub async fn serve_status(&self, state: &AppState, requester: &str) -> PeerLoginStatus {
        let is_broker = self.broker_id().as_deref() == Some(self.self_id().as_str());
        let borrowed = self.store.loans_open(LoanRole::Borrower).unwrap_or_default();
        let borrowed_from = borrowed.iter().map(|loan| loan.peer.clone()).collect::<HashSet<_>>().into_iter().collect();
        let mut borrowed_from_by_kind: BTreeMap<ProviderKind, Vec<MachineId>> = BTreeMap::new();
        for loan in &borrowed {
            let peers = borrowed_from_by_kind.entry(loan.provider).or_default();
            if !peers.contains(&loan.peer) {
                peers.push(loan.peer.clone());
            }
        }
        let lenders_by_kind =
            LENDABLE_KINDS.into_iter().filter_map(|kind| Some((kind, self.lender_for(kind)?))).collect::<BTreeMap<_, _>>();
        let mut busy_loans = Vec::new();
        for loan in self.store.loans_open(LoanRole::Borrower).unwrap_or_default() {
            if let Some(instance) = &loan.local_instance
                && state.orchestrator.login_sessions_busy(loan.provider, instance).await
            {
                busy_loans.push(loan.loan_id);
            }
        }
        let allows_logins = self.network.policy_scopes(requester).contains(&Scope::MachineLogins);
        let lendable = if allows_logins { self.lendable(state).await } else { Vec::new() };
        let lendable_kinds = if allows_logins {
            LENDABLE_KINDS
                .into_iter()
                .filter(|kind| {
                    self.provider_lending_allowed(*kind)
                        && (*kind == ProviderKind::Omp || lendable.iter().any(|account| account.provider == *kind))
                })
                .collect()
        } else {
            Vec::new()
        };
        PeerLoginStatus {
            broker: self.broker_id(),
            is_broker,
            lendable,
            borrowed_from,
            busy_loans,
            lenders_by_kind,
            borrowed_from_by_kind,
            lendable_kinds,
        }
    }

    /// `peer.login.usage`: the plan limits the broker already reads for the account.
    pub async fn serve_usage(&self, state: &AppState, params: PeerLoginUsageParams) -> Result<UsageLimitsResult, RpcError> {
        self.ensure_broker(params.provider)?;
        let instance = ProviderInstance { kind: params.provider, instance: params.account };
        let limits = state
            .orchestrator
            .usage()
            .limits(UsageLimitsParams { cached: true, instances: vec![instance.clone()], ..Default::default() })
            .await;
        let default =
            crate::provider_accounts::resolve(&state.settings.get().providers.get(&instance.kind).cloned().unwrap_or_default(), None, None);
        Ok(lent_usage(limits, &instance, &default))
    }

    // ---- lender: rotation ----

    fn record_seen(&self, kind: ProviderKind, account: &str, login: &BorrowedLogin) -> bool {
        let print = fingerprint(login_token(login));
        let changed = {
            let mut seen = lock(&self.seen);
            let previous = seen.insert((kind, account.to_string()), print);
            previous.is_some_and(|previous| previous != print)
        };
        // Claude revokes every outstanding token when it refreshes; Codex keeps the old one until it expires, but a
        // borrower holding the new one never needs to borrow again at expiry.
        changed && matches!(kind, ProviderKind::ClaudeCode | ProviderKind::Codex)
    }

    /// Note the token a lent account has now. When it differs from the last one seen, the harness rotated
    /// it and every outstanding Claude loan is dead: push the new token to the other borrowers.
    async fn observe(&self, state: &AppState, kind: ProviderKind, account: &str, login: &BorrowedLogin) {
        if self.record_seen(kind, account, login) {
            self.push_rotation_excluding(state, kind, account, login, None).await;
        }
    }

    /// Send a rotated credential to every borrower of the account.
    pub async fn push_rotation(&self, state: &AppState, kind: ProviderKind, account: &str, login: &BorrowedLogin) {
        self.push_rotation_excluding(state, kind, account, login, None).await;
    }

    async fn push_rotation_excluding(
        &self,
        state: &AppState,
        kind: ProviderKind,
        account: &str,
        login: &BorrowedLogin,
        exclude_peer: Option<&str>,
    ) {
        let _ = state;
        let Some(membership) = self.network.membership() else { return };
        let me = self.self_id();
        let now = Utc::now();
        let eligible = {
            let _borrow_guard = self.borrow_gate.lock().await;
            let loans: Vec<LoanRow> = self
                .store
                .loans_open(LoanRole::Lender)
                .unwrap_or_default()
                .into_iter()
                .filter(|loan| loan.provider == kind && loan.account == account)
                .collect();
            if !self.provider_lending_allowed(kind) || !self.lends(kind) {
                for loan in loans {
                    let _ = self.store.loan_release(&loan.loan_id);
                }
                return;
            }
            let projection = membership.projection();
            let mut eligible = Vec::new();
            for loan in loans {
                if exclude_peer == Some(loan.peer.as_str()) {
                    continue;
                }
                if loan.expires_at.is_some_and(|at| at <= now) {
                    let _ = self.store.loan_release(&loan.loan_id);
                    continue;
                }
                let Some(entry) = projection.entry(&loan.peer).filter(|entry| entry.removed.is_none() && !entry.paused) else {
                    let _ = self.store.loan_release(&loan.loan_id);
                    continue;
                };
                if !self.network.policy_scopes(&loan.peer).contains(&Scope::MachineLogins) {
                    let _ = self.store.loan_release(&loan.loan_id);
                    continue;
                }
                eligible.push((loan, entry.descriptor.sealing_key.clone()));
            }
            eligible
        };
        for (loan, sealing_key) in eligible {
            let sealed = match seal_login(&sealing_key, &login_context(&loan.loan_id, &me, &loan.peer, kind), login) {
                Ok(sealed) => sealed,
                Err(error) => {
                    let _ = self.store.loan_pushed(&loan.loan_id, Utc::now(), None, Some(&format!("{error:#}")));
                    continue;
                }
            };
            let expires_at = Some(bound_loan_expiry(Utc::now(), expiry_of(login)));
            let params = PeerLoginPushParams { loan_id: loan.loan_id.clone(), provider: kind, sealed, expires_at };
            match self.hub.call(&loan.peer, PeerLoginPush::NAME, serde_json::to_value(&params).unwrap_or_default()).await {
                Ok(_) => {
                    let _ = self.store.loan_pushed(&loan.loan_id, Utc::now(), expires_at, None);
                    tracing::info!(target: TARGET, machine = %loan.peer, "pushed a rotated login");
                }
                Err(CallFailure::Remote(error)) if error.code == codes::NOT_FOUND => {
                    // The borrower forgot the loan (it restarted or expired); release locally too.
                    let _borrow_guard = self.borrow_gate.lock().await;
                    let _ = self.store.loan_release(&loan.loan_id);
                }
                Err(failure) => {
                    let _ = self.store.loan_pushed(&loan.loan_id, Utc::now(), None, Some(&failure.to_string()));
                }
            }
        }
    }

    /// One look at the lent accounts: notice a rotation, and have the harness refresh a login that is about to
    /// expire. A Claude refresh revokes the token borrowers run on, so it waits until no borrower has a turn running
    /// (up to [`REFRESH_FORCED_MS`] before expiry). A failed refresh is not tried again for [`REFRESH_RETRY`].
    pub(crate) async fn watch_lent(&self, state: &AppState) {
        let loans = self.store.loans_open(LoanRole::Lender).unwrap_or_default();
        let mut accounts: Vec<(ProviderKind, String)> = Vec::new();
        for loan in &loans {
            if matches!(loan.provider, ProviderKind::ClaudeCode | ProviderKind::Codex)
                && self.provider_lending_allowed(loan.provider)
                && !accounts.contains(&(loan.provider, loan.account.clone()))
            {
                accounts.push((loan.provider, loan.account.clone()));
            }
        }
        for (kind, account) in accounts {
            let key = (kind, account.clone());
            let backing_off = lock(&self.refresh_failed).get(&key).is_some_and(|at| at.elapsed() < REFRESH_RETRY);
            let instance = ProviderInstance { kind, instance: account.clone() };
            let login = match kind {
                ProviderKind::ClaudeCode => {
                    let Ok(context) = crate::provider_accounts::context(state, &instance) else { continue };
                    let Some(mut stored) = login_lend::read_claude(&context).await else { continue };
                    let forced = claude_expires_within(&stored, REFRESH_FORCED_MS);
                    if claude_expires_within(&stored, REFRESH_AHEAD_MS) && !backing_off {
                        let borrowers: Vec<&LoanRow> =
                            loans.iter().filter(|loan| loan.provider == kind && loan.account == account).collect();
                        if forced || !self.borrowers_busy(&borrowers).await {
                            let _gate = self.refresh_gate.lock().await;
                            if let Some(again) = login_lend::read_claude(&context).await {
                                stored = again;
                            }
                            if claude_expires_within(&stored, REFRESH_AHEAD_MS) {
                                match login_lend::refresh_claude(&context, context.binary.as_deref()).await {
                                    Ok(()) => {
                                        lock(&self.refresh_failed).remove(&key);
                                        if let Some(again) = login_lend::read_claude(&context).await {
                                            stored = again;
                                        }
                                    }
                                    Err(reason) => {
                                        lock(&self.refresh_failed).insert(key.clone(), std::time::Instant::now());
                                        tracing::warn!(target: TARGET, reason, "could not refresh the lent Claude login");
                                    }
                                }
                            }
                        }
                    }
                    BorrowedLogin::Claude { access_token: stored.access_token, expires_at_ms: stored.expires_at_ms }
                }
                _ => {
                    let provider = state.settings.get().providers.get(&kind).cloned().unwrap_or_default();
                    let Ok(env) = crate::provider_accounts::environment(&provider, kind, &account) else { continue };
                    let Ok(mut stored) = login_lend::read_codex(&env) else { continue };
                    if codex_expires_within(&stored, CODEX_REFRESH_AHEAD_MS) && !backing_off {
                        let _gate = self.refresh_gate.lock().await;
                        // Another look may have renewed it while this one waited for the gate.
                        if let Ok(again) = login_lend::read_codex(&env) {
                            stored = again;
                        }
                        if codex_expires_within(&stored, CODEX_REFRESH_AHEAD_MS) {
                            let binary = provider.binary.clone().map(std::path::PathBuf::from);
                            match koko_drivers::codex::refresh_account_login(state.settings.dir(), binary.as_ref(), &env).await {
                                Ok(()) => {
                                    if let Ok(again) = login_lend::read_codex(&env) {
                                        stored = again;
                                    }
                                }
                                Err(reason) => tracing::warn!(target: TARGET, reason, "could not renew the lent Codex login"),
                            }
                        }
                        if codex_expires_within(&stored, CODEX_REFRESH_AHEAD_MS) {
                            lock(&self.refresh_failed).insert(key.clone(), std::time::Instant::now());
                        } else {
                            lock(&self.refresh_failed).remove(&key);
                        }
                    }
                    BorrowedLogin::Codex {
                        access_token: stored.access_token,
                        account_id: stored.account_id,
                        plan_type: stored.plan_type,
                        id_token: stored.id_token,
                    }
                }
            };
            self.observe(state, kind, &account, &login).await;
        }
    }

    /// Whether any of these borrowers has a turn running on its loan now (`busy_loans`). A borrower that doesn't
    /// answer, or an older one that doesn't say, counts as idle: the refresh is never put off for good.
    async fn borrowers_busy(&self, loans: &[&LoanRow]) -> bool {
        let peers: HashSet<&str> = loans.iter().map(|loan| loan.peer.as_str()).collect();
        for peer in peers {
            if let Ok(Ok(value)) = tokio::time::timeout(STATUS_WAIT, self.hub.call(peer, PeerLoginStatusMethod::NAME, Value::Null)).await
                && let Ok(status) = serde_json::from_value::<PeerLoginStatus>(value)
                && loans.iter().any(|loan| loan.peer == peer && status.busy_loans.contains(&loan.loan_id))
            {
                return true;
            }
        }
        false
    }

    // ---- omp ----

    async fn stop_omp(&self) {
        let mut running = self.omp.lock().await;
        if let Some(mut child) = running.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }

    async fn stop_omp_if_unused(&self) {
        let has_omp_loan =
            self.store.loans_open(LoanRole::Lender).unwrap_or_default().into_iter().any(|loan| loan.provider == ProviderKind::Omp);
        if !has_omp_loan || !self.lends(ProviderKind::Omp) || !self.provider_lending_allowed(ProviderKind::Omp) {
            self.stop_omp().await;
        }
    }

    /// The URL and bearer token of the `omp auth-broker serve` this machine runs for the others.
    async fn omp_login(&self, state: &AppState) -> Result<BorrowedLogin, String> {
        if !self.lends(ProviderKind::Omp) || !self.provider_lending_allowed(ProviderKind::Omp) {
            self.stop_omp().await;
            return Err("omp sign-in lending is not enabled on this machine.".into());
        }
        let settings = state.settings.get();
        let provider = settings.providers.get(&ProviderKind::Omp).cloned().unwrap_or_default();
        let env = crate::provider_accounts::environment(&provider, ProviderKind::Omp, "default").map_err(|error| error.to_string())?;
        let binary = koko_drivers::binary::resolve(ProviderKind::Omp, provider.binary.clone().map(std::path::PathBuf::from).as_ref())
            .map_err(|error| error.to_string())?;
        let status = self
            .network
            .tailscale
            .status()
            .await
            .map_err(|_| "Sharing omp's sign-in needs Tailscale running on the machine that shares it.".to_string())?;
        let ip = status
            .self_node
            .as_ref()
            .and_then(|node| node.ip())
            .ok_or("Sharing omp's sign-in needs a Tailscale address on the machine that shares it.")?;
        let url = format!("http://{ip}:{OMP_BROKER_PORT}");
        {
            let mut running = self.omp.lock().await;
            let alive = match running.as_mut() {
                Some(child) => child.try_wait().ok().flatten().is_none(),
                None => false,
            };
            if !alive {
                use koko_protocol::process::NoWindow;
                let mut command = tokio::process::Command::new(&binary).no_window();
                command
                    .args(["auth-broker", "serve", &format!("--bind={ip}:{OMP_BROKER_PORT}")])
                    .envs(&env)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(false);
                *running = Some(command.spawn().map_err(|error| format!("Could not start omp's sign-in sharing: {error}"))?);
            }
        }
        let mut command = {
            use koko_protocol::process::NoWindow;
            tokio::process::Command::new(&binary).no_window()
        };
        command.args(["auth-broker", "token"]).envs(&env).stdin(std::process::Stdio::null());
        let output = tokio::time::timeout(Duration::from_secs(10), command.output())
            .await
            .map_err(|_| "omp did not hand over its sign-in in time. Try again.".to_string())?
            .map_err(|error| error.to_string())?;
        let token = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !output.status.success() || token.is_empty() {
            return Err("omp has no sign-in to share. Run `omp auth-broker login` on this machine first.".into());
        }
        Ok(BorrowedLogin::Omp { url, token })
    }

    // ---- client methods ----

    /// `login.broker.status`. Each agent is described against its own effective lender.
    pub async fn status(&self, state: &AppState) -> LoginBrokerStatus {
        let broker_id = self.broker_id();
        let me = self.self_id();
        let is_broker = broker_id.as_deref() == Some(me.as_str());
        let info = |id: &String| BrokerInfo {
            machine_id: id.clone(),
            name: Some(self.member_name(id)),
            reachable: *id == me || self.hub.target(id).is_some_and(|target| target.online),
        };
        let broker = broker_id.as_ref().map(info);
        // What each lender can lend, from the lender itself, asked once per machine.
        let mut remote: HashMap<String, Option<PeerLoginStatus>> = HashMap::new();
        let mut local_lendable: Option<Vec<LendableAccount>> = None;
        let settings = state.settings.get();
        let mut providers = Vec::new();
        // Only harnesses with an account sign-in: omp, OpenCode and pi have none to lend or borrow.
        for kind in [ProviderKind::ClaudeCode, ProviderKind::Codex] {
            let lender = self.lender_for(kind);
            let lends_here = lender.as_deref() == Some(me.as_str());
            let lender_info = lender.as_ref().map(info);
            if lends_here && local_lendable.is_none() {
                local_lendable = Some(self.lendable(state).await);
            }
            let from_lender = match &lender {
                Some(id) if !lends_here => {
                    if !remote.contains_key(id) {
                        let status =
                            match tokio::time::timeout(STATUS_WAIT, self.hub.call(id, PeerLoginStatusMethod::NAME, Value::Null)).await {
                                Ok(Ok(value)) => serde_json::from_value::<PeerLoginStatus>(value).ok(),
                                _ => None,
                            };
                        remote.insert(id.clone(), status);
                    }
                    remote.get(id).cloned().flatten()
                }
                _ => None,
            };
            let bound = settings
                .providers
                .get(&kind)
                .map(|provider| {
                    provider
                        .accounts
                        .keys()
                        .filter_map(|id| self.binding(kind, id).map(|account| (id.clone(), account)))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let (local_account, broker_account) = bound.first().cloned().map(|(l, b)| (Some(l), Some(b))).unwrap_or((None, None));
            let lendable: Vec<LendableAccount> = if lends_here {
                local_lendable.iter().flatten().filter(|a| a.provider == kind).cloned().collect()
            } else {
                from_lender.as_ref().map(|r| r.lendable.iter().filter(|a| a.provider == kind).cloned().collect()).unwrap_or_default()
            };
            let (state_of, message) = if let Some(local) = &local_account {
                match self.account_view(kind, local) {
                    Some(view) => (view.state, view.message),
                    None => (BrokerLoginState::NotUsed, None),
                }
            } else if lends_here {
                // Lending means something is signed in here to lend.
                (if lendable.is_empty() { BrokerLoginState::NotUsed } else { BrokerLoginState::Lending }, None)
            } else if lender.is_none() {
                (BrokerLoginState::NotUsed, None)
            } else if from_lender.is_none() {
                let error = BrokerError::Offline(lender_info.as_ref().and_then(|b| b.name.clone()).unwrap_or_default());
                (error.state(), Some(error.message(kind)))
            } else if lendable.is_empty() {
                let name = lender_info.as_ref().and_then(|b| b.name.clone()).unwrap_or_default();
                (BrokerLoginState::BrokerNotSignedIn, Some(format!("{} is not signed in on {name} yet.", kind.display_name())))
            } else {
                (BrokerLoginState::NotUsed, None)
            };
            providers.push(BrokerProviderStatus {
                provider: kind,
                state: state_of,
                local_account,
                broker_account,
                lendable,
                message,
                sessions: 0,
            });
        }
        let to_loan_view = |loan: LoanRow| BrokerLoanView {
            loan_id: loan.loan_id,
            machine_id: loan.peer,
            provider: loan.provider,
            account: loan.account,
            created_at: loan.created_at,
            expires_at: loan.expires_at,
            generation: Some(loan.generation),
            last_pushed_at: loan.last_pushed_at,
            last_error: loan.last_error,
        };
        let loans = if self.lends_any() {
            self.store.loans_open(LoanRole::Lender).unwrap_or_default().into_iter().map(to_loan_view).collect()
        } else {
            Vec::new()
        };
        let borrowed_loans = self.store.loans_open(LoanRole::Borrower).unwrap_or_default().into_iter().map(to_loan_view).collect();
        LoginBrokerStatus {
            broker,
            is_broker,
            providers,
            loans,
            borrowed_loans,
            lender: self.lender_status(),
            lenders: self.lender_candidates(),
            lenders_by_kind: self.lenders_by_kind(),
        }
    }

    /// `login.broker.revoke`: revoke open lent or borrowed loans by `loan_id`, `machine_id`, `provider`, or `all`.
    pub async fn revoke(&self, state: &AppState, params: LoginBrokerRevokeParams) -> Result<LoginBrokerRevokeResult, RpcError> {
        if !params.all && params.loan_id.is_none() && params.machine_id.is_none() && params.provider.is_none() {
            return Err(RpcError::invalid_params("specify loan_id, machine_id, provider, or all: true to revoke loans"));
        }
        let matches = |loan: &LoanRow| {
            params.loan_id.as_deref().is_none_or(|id| loan.loan_id == id)
                && params.machine_id.as_deref().is_none_or(|peer| loan.peer == peer)
                && params.provider.is_none_or(|provider| loan.provider == provider)
        };
        let mut released: u32 = 0;
        let lender_revoked: Vec<(String, String)> = {
            let _borrow_guard = self.borrow_gate.lock().await;
            let mut revoked = Vec::new();
            for loan in self.store.loans_open(LoanRole::Lender).unwrap_or_default() {
                if matches(&loan) && self.store.loan_release(&loan.loan_id).unwrap_or(false) {
                    released += 1;
                    revoked.push((loan.peer, loan.loan_id));
                }
            }
            revoked
        };
        if self.network.is_enabled() {
            for (peer, loan_id) in lender_revoked {
                let _ =
                    tokio::time::timeout(STATUS_WAIT, self.hub.call(&peer, PeerLoginRelease::NAME, json!({ "loan_id": loan_id }))).await;
            }
        }
        for loan in self.store.loans_open(LoanRole::Borrower).unwrap_or_default() {
            if !matches(&loan) {
                continue;
            }
            self.release_borrower_lease(state, &loan).await;
            released += 1;
            if self.network.is_enabled() {
                let _ = tokio::time::timeout(
                    STATUS_WAIT,
                    self.hub.call(&loan.peer, PeerLoginRelease::NAME, json!({ "loan_id": loan.loan_id })),
                )
                .await;
            }
        }
        self.stop_omp_if_unused().await;
        Ok(LoginBrokerRevokeResult { released })
    }

    /// `login.broker.bind`.
    pub async fn bind(&self, state: &AppState, params: LoginBrokerBindParams) -> Result<LoginBrokerStatus, RpcError> {
        if !broker_supports(params.provider) {
            return Err(RpcError::invalid_params(format!(
                "{} sign-ins are not lent. Push its key instead.",
                params.provider.display_name()
            )));
        }
        if params.instance == "default" {
            return Err(RpcError::invalid_params(
                "The CLI account keeps its own sign-in. Create a named account to use another machine's sign-in.",
            ));
        }
        let exists =
            state.settings.get().providers.get(&params.provider).is_some_and(|provider| provider.accounts.contains_key(&params.instance));
        if !exists {
            return Err(RpcError::not_found("account"));
        }
        let here = self.borrower(Some(&params.instance));
        let previous = self.binding(params.provider, &params.instance);
        // Choosing (or dropping) the lender's account by hand settles an account the lender had no sign-in for.
        self.set_unmatched(params.provider, &params.instance, None);
        if let Some(account) = &params.broker_account {
            let refuse = |error: BrokerError| error.rpc_error(params.provider, &here);
            let lender = self.lender_status_for(Some(params.provider)).ok_or_else(|| refuse(BrokerError::NoBroker))?;
            if lender.machine_id == self.self_id() {
                return Err(refuse(BrokerError::IsSelf));
            }
            // Accounts already bound keep borrowing; a new one binds only to a lender someone chose, or one that is always on.
            if previous.is_none() && !lender.usable_for_new {
                return Err(refuse(BrokerError::NotForNew(lender.reason.unwrap_or_default())));
            }
            self.set_binding(params.provider, &params.instance, Some(account)).map_err(RpcError::internal)?;
            // Borrow once now, so a lender that refuses says so while the account is being set up, not at its
            // first message. An offline lender is not a refusal: the account borrows once it is back.
            let lease = self.lease_for(params.provider, &params.instance, account);
            // Binding is the choice of the lender's account, so the account takes its email.
            let lent = match self.borrow_as(&lease, false, true).await {
                Err(error) if error.refuses_binding() => {
                    let _ = self.set_binding(params.provider, &params.instance, previous.as_deref());
                    if previous.as_deref() != Some(account.as_str()) {
                        lock(&self.leases).remove(&(params.provider, params.instance.clone()));
                    }
                    return Err(refuse(error));
                }
                outcome => outcome.is_ok(),
            };
            if lent {
                // A borrow that worked is the account working here: it is no longer signed out (#16).
                state.orchestrator.account_seen_signed_in(&ProviderInstance { kind: params.provider, instance: params.instance.clone() });
            }
            // An offline lender, or an older one that doesn't say: the email its machine last published.
            if !lent || self.account_email(params.provider, &params.instance).is_none() {
                let published = crate::network::accounts_sync::lender_key(state, &lender.machine_id, params.provider, account)
                    .and_then(|key| crate::accounts_shared::parse_key(&key).map(|(_, email)| email.to_string()));
                match published {
                    Some(email) => self.remember_email(params.provider, &params.instance, &email, None),
                    // Another account than before, not known yet: the first borrow takes its email.
                    None if !lent && previous.as_deref() != Some(account.as_str()) => self.clear_email(params.provider, &params.instance),
                    None => {}
                }
            }
        } else {
            self.set_binding(params.provider, &params.instance, None).map_err(RpcError::internal)?;
        }
        if params.broker_account.is_none() {
            // Unbinding: serialize with any in-flight borrow via `lease.gate`, release the loan, and drop cached tokens.
            let existing = lock(&self.leases).get(&(params.provider, params.instance.clone())).cloned();
            if let Some(lease) = existing {
                let _gate = lease.gate.lock().await;
                let (loan, broker) = {
                    let mut lease_state = lock(&lease.state);
                    let out = (lease_state.loan_id.take(), lease_state.broker.clone());
                    lease_state.generation = 0;
                    lease_state.login = None;
                    lease_state.expires_at = None;
                    out
                };
                lock(&self.leases).remove(&(params.provider, params.instance.clone()));
                if let Some(loan_id) = loan {
                    let _ = self.store.loan_release(&loan_id);
                    let _ = self.hub.call(&broker, PeerLoginRelease::NAME, json!({ "loan_id": loan_id })).await;
                }
            }
            for row in self.store.loans_open(LoanRole::Borrower).unwrap_or_default() {
                if row.provider == params.provider && row.local_instance.as_deref() == Some(params.instance.as_str()) {
                    let _ = self.store.loan_release(&row.loan_id);
                    let _ = self.hub.call(&row.peer, PeerLoginRelease::NAME, json!({ "loan_id": row.loan_id })).await;
                }
            }
            // A session that holds the lent token must not outlive the loan.
            state.orchestrator.end_login_sessions(params.provider, &params.instance, false).await;
        }
        state.account_identities.invalidate(&ProviderInstance { kind: params.provider, instance: params.instance });
        Ok(self.status(state).await)
    }

    /// `peer.login.release_all` on the old broker, after a move.
    pub async fn serve_release_all(&self, state: &AppState, params: PeerLoginReleaseAllParams) -> PeerLoginReleaseAllResult {
        // A machine that still lends an agent keeps that agent's loans and sign-ins: this is only for the old lender
        // after the register moved, so no other member can sign a working lender out. With `providers`, only those
        // agents moved.
        let released_kind = |kind: ProviderKind| (params.providers.is_empty() || params.providers.contains(&kind)) && !self.lends(kind);
        let loans: Vec<LoanRow> = {
            let _borrow_guard = self.borrow_gate.lock().await;
            let loans: Vec<LoanRow> = self
                .store
                .loans_open(LoanRole::Lender)
                .unwrap_or_default()
                .into_iter()
                .filter(|loan| released_kind(loan.provider))
                .collect();
            for loan in &loans {
                let _ = self.store.loan_release(&loan.loan_id);
            }
            loans
        };
        self.stop_omp_if_unused().await;
        // The borrowers have usually let their loans go already; the history says what this machine lent.
        let lent = self.store.accounts_ever_lent().unwrap_or_default();
        let mut signed_out = Vec::new();
        if params.sign_out {
            for (kind, account) in lent.into_iter().filter(|(kind, _)| released_kind(*kind)) {
                // The CLI account is the user's own sign-in on this machine: it stops lending, nothing more.
                if account == "default" {
                    continue;
                }
                let instance = ProviderInstance { kind, instance: account };
                if crate::provider_accounts::sign_out(state, instance.into()).await.is_ok() && !signed_out.contains(&kind) {
                    signed_out.push(kind);
                }
            }
        }
        lock(&self.seen).retain(|(kind, _), _| !released_kind(*kind));
        PeerLoginReleaseAllResult { released: loans.len() as u32, signed_out }
    }

    // ---- this machine left the network ----

    /// This machine was removed, or its network was turned off: drop every borrowed login it holds, release the
    /// loans, and end the sessions running on them (§2.5, §9.4). The broker hears of a release only while the network
    /// is on; a removed machine's loans expire there on their own. Returns how many loans ended.
    pub async fn forget_borrowed(&self, state: &AppState) -> usize {
        let leases: Vec<Arc<Lease>> = lock(&self.leases).values().cloned().collect();
        let mut ended: Vec<(ProviderKind, String)> = Vec::new();
        for lease in leases {
            let _gate = lease.gate.lock().await;
            *lock(&lease.state) = LeaseState::default();
            lock(&self.leases).remove(&(lease.kind, lease.instance.clone()));
            ended.push((lease.kind, lease.instance.clone()));
        }
        let loans = self.store.loans_open(LoanRole::Borrower).unwrap_or_default();
        for loan in &loans {
            let _ = self.store.loan_release(&loan.loan_id);
            if self.network.is_enabled() {
                let _ = tokio::time::timeout(
                    STATUS_WAIT,
                    self.hub.call(&loan.peer, PeerLoginRelease::NAME, json!({ "loan_id": loan.loan_id })),
                )
                .await;
            }
            if let Some(instance) = &loan.local_instance
                && !ended.contains(&(loan.provider, instance.clone()))
            {
                ended.push((loan.provider, instance.clone()));
            }
        }
        for (kind, instance) in &ended {
            // A session that holds the lent token must not outlive the loan.
            state.orchestrator.end_login_sessions(*kind, instance, false).await;
        }
        if !ended.is_empty() {
            tracing::info!(target: TARGET, loans = loans.len(), accounts = ended.len(), "this machine left its network; dropped its borrowed logins");
        }
        loans.len()
    }

    // ---- the register moved: borrow from the new broker ----

    /// Borrow again from the current broker for every loan held from another machine, and let the old
    /// one go. Called each tick, so a member that was offline during a move catches up when it returns.
    /// The account is the one with the same email on the new lender, never just any account of the harness; when
    /// it has none, the account is left unbound and says so ([`BrokerError::Unmatched`]).
    async fn rebind_borrowers(&self, state: &AppState) {
        let me = self.self_id();
        if self.lends_any() {
            // This machine became the lender of an agent: it signs that agent in itself, and a binding here would only
            // refuse its threads.
            self.drop_own_bindings(state).await;
        }
        // What each new lender can lend, asked once per look (`None`: it didn't answer).
        let mut lendable: HashMap<String, Option<Vec<LendableAccount>>> = HashMap::new();
        for loan in self.store.loans_open(LoanRole::Borrower).unwrap_or_default() {
            // Each agent follows its own lender.
            let current = self.lender_for(loan.provider);
            if current.as_deref() == Some(loan.peer.as_str()) {
                continue;
            }
            let (Some(instance), Some(new_broker)) = (loan.local_instance.clone(), current.clone()) else {
                // No broker any more, or the lender left: nothing backs the loan, so the sessions on it end.
                self.release_borrower_lease(state, &loan).await;
                continue;
            };
            if new_broker == me {
                // Released by `drop_own_bindings`; a loan whose binding was already gone only needs releasing.
                self.release_borrower_lease(state, &loan).await;
                continue;
            }
            if !lendable.contains_key(&new_broker) {
                let answer = self.lendable_on(&new_broker).await;
                lendable.insert(new_broker.clone(), answer);
            }
            // Not reachable yet: try again next look.
            let Some(Some(on_lender)) = lendable.get(&new_broker) else { continue };
            let offered: Vec<&LendableAccount> = on_lender.iter().filter(|account| account.provider == loan.provider).collect();
            let expected = self
                .account_email(loan.provider, &instance)
                .or_else(|| self.published_email(state, &loan.peer, loan.provider, &loan.account));
            let matched = expected
                .as_deref()
                .and_then(|want| offered.iter().find(|account| account.email.as_deref().is_some_and(|email| same_email(email, want))))
                .map(|account| account.account.clone());
            let Some(account) = matched else {
                self.leave_unmatched(state, &loan, &instance, &new_broker, expected.as_deref()).await;
                continue;
            };
            if expected.is_some() && self.account_email(loan.provider, &instance).is_none() {
                self.remember_email(loan.provider, &instance, expected.as_deref().unwrap_or_default(), None);
            }
            if account != loan.account {
                let _ = self.set_binding(loan.provider, &instance, Some(&account));
            }
            let lease = self.lease_for(loan.provider, &instance, &account);
            // Borrow from the new broker first; the old loan is released only once the new one works.
            if self.borrow(&lease, true).await.is_ok() {
                let _ = self.store.loan_release(&loan.loan_id);
                let _ = self.hub.call(&loan.peer, PeerLoginRelease::NAME, json!({ "loan_id": loan.loan_id })).await;
                // The old broker's token is no good once it signs out: idle sessions start over on the new one.
                state.orchestrator.end_login_sessions(loan.provider, &instance, true).await;
                tracing::info!(target: TARGET, provider = loan.provider.as_str(), "borrowed again from the new login broker");
            }
        }
        let open_bound: HashSet<(ProviderKind, String)> = self
            .store
            .loans_open(LoanRole::Borrower)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|loan| loan.local_instance.map(|instance| (loan.provider, instance)))
            .collect();
        for (key, bound_account) in self.store.meta_list_prefix(BINDING_PREFIX).unwrap_or_default() {
            if bound_account.is_empty() {
                continue;
            }
            let Some((kind, instance)) = parse_account_key(BINDING_PREFIX, &key) else { continue };
            if !matches!(kind, ProviderKind::ClaudeCode | ProviderKind::Codex) {
                continue;
            }
            let instance = instance.to_string();
            if open_bound.contains(&(kind, instance.clone())) {
                continue;
            }
            let Some(new_broker) = self.lender_for(kind) else { continue };
            if new_broker == me {
                continue;
            }
            let Some(expected) = self.account_email(kind, &instance) else { continue };
            if !lendable.contains_key(&new_broker) {
                let answer = self.lendable_on(&new_broker).await;
                lendable.insert(new_broker.clone(), answer);
            }
            let Some(Some(on_lender)) = lendable.get(&new_broker) else { continue };
            let offered: Vec<&LendableAccount> = on_lender.iter().filter(|account| account.provider == kind).collect();
            if offered.iter().any(|account| account.account == bound_account) {
                continue;
            }
            let Some(account) = offered
                .iter()
                .find(|account| account.email.as_deref().is_some_and(|email| same_email(email, &expected)))
                .map(|account| account.account.clone())
            else {
                continue;
            };
            if account == bound_account {
                continue;
            }
            let _ = self.set_binding(kind, &instance, Some(&account));
            let lease = self.lease_for(kind, &instance, &account);
            if self.borrow(&lease, true).await.is_ok() {
                state.orchestrator.end_login_sessions(kind, &instance, true).await;
                tracing::info!(target: TARGET, provider = kind.as_str(), "borrowed again from the new login broker");
            }
        }
        let tick = self.ticks.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if tick.is_multiple_of(UNMATCHED_EVERY) {
            self.recheck_unmatched(state, lendable).await;
        }
    }

    /// What `machine` can lend now, or `None` when it doesn't answer.
    async fn lendable_on(&self, machine: &str) -> Option<Vec<LendableAccount>> {
        match tokio::time::timeout(STATUS_WAIT, self.hub.call(machine, PeerLoginStatusMethod::NAME, Value::Null)).await {
            Ok(Ok(value)) => Some(serde_json::from_value::<PeerLoginStatus>(value).map(|status| status.lendable).unwrap_or_default()),
            _ => None,
        }
    }

    /// The email `machine` published for one of its accounts (its holdings), for a lender that doesn't say.
    fn published_email(&self, state: &AppState, machine: &str, kind: ProviderKind, account: &str) -> Option<String> {
        let key = crate::network::accounts_sync::lender_key(state, machine, kind, account)?;
        crate::accounts_shared::parse_key(&key).map(|(_, email)| email.to_string())
    }

    /// The new lender has no sign-in for this account: let the old loan go, leave the account unbound, and record
    /// which lender and email it waits for. A turn running on the old token finishes; nothing new starts on it.
    async fn leave_unmatched(&self, state: &AppState, loan: &LoanRow, instance: &str, lender: &str, email: Option<&str>) {
        let key = (loan.provider, instance.to_string());
        let _ = self.store.loan_release(&loan.loan_id);
        let cleared_current = loop {
            let current = lock(&self.leases).get(&key).cloned();
            match current {
                Some(lease) => {
                    let gate = lease.gate.lock().await;
                    let mut lease_state = lock(&lease.state);
                    let mut leases = lock(&self.leases);
                    let is_current_entry = leases.get(&key).is_some_and(|entry| Arc::ptr_eq(entry, &lease));
                    if !is_current_entry {
                        if lease_state.loan_id.as_deref() == Some(loan.loan_id.as_str()) {
                            *lease_state = LeaseState::default();
                        }
                        drop(leases);
                        drop(lease_state);
                        drop(gate);
                        continue;
                    }
                    let matches_binding = self.binding(loan.provider, instance).as_deref() == Some(loan.account.as_str());
                    let has_newer_loan = self.store.loans_open(LoanRole::Borrower).unwrap_or_default().into_iter().any(|row| {
                        row.provider == loan.provider && row.local_instance.as_deref() == Some(instance) && row.loan_id != loan.loan_id
                    });
                    let matches_loan = lease_state.loan_id.as_deref() == Some(loan.loan_id.as_str())
                        || (lease_state.loan_id.is_none() && lease.account == loan.account && matches_binding);
                    let cleared = if matches_binding && !has_newer_loan && matches_loan {
                        *lease_state = LeaseState::default();
                        leases.remove(&key);
                        let _ = self.set_binding(loan.provider, instance, None);
                        self.set_unmatched(loan.provider, instance, Some((lender, email)));
                        true
                    } else {
                        false
                    };
                    drop(leases);
                    drop(lease_state);
                    drop(gate);
                    break cleared;
                }
                None => {
                    let leases = lock(&self.leases);
                    if leases.get(&key).is_some() {
                        drop(leases);
                        continue;
                    }
                    let matches_binding = self.binding(loan.provider, instance).as_deref() == Some(loan.account.as_str());
                    let has_newer_loan = self.store.loans_open(LoanRole::Borrower).unwrap_or_default().into_iter().any(|row| {
                        row.provider == loan.provider && row.local_instance.as_deref() == Some(instance) && row.loan_id != loan.loan_id
                    });
                    let cleared = if matches_binding && !has_newer_loan {
                        let _ = self.set_binding(loan.provider, instance, None);
                        self.set_unmatched(loan.provider, instance, Some((lender, email)));
                        true
                    } else {
                        false
                    };
                    drop(leases);
                    break cleared;
                }
            }
        };
        let _ =
            tokio::time::timeout(STATUS_WAIT, self.hub.call(&loan.peer, PeerLoginRelease::NAME, json!({ "loan_id": loan.loan_id }))).await;
        if cleared_current {
            state.orchestrator.end_login_sessions(loan.provider, instance, true).await;
            tracing::info!(target: TARGET, provider = loan.provider.as_str(), "the new lender has no sign-in for a borrowed account; left it unbound");
        }
    }

    /// Accounts left unmatched bind again once the current lender has their email (signed in there since).
    async fn recheck_unmatched(&self, state: &AppState, known: HashMap<String, Option<Vec<LendableAccount>>>) {
        let entries: Vec<(ProviderKind, String, String, Option<String>)> = self
            .store
            .meta_list_prefix(UNMATCHED_PREFIX)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(key, _)| {
                let (kind, instance) = parse_account_key(UNMATCHED_PREFIX, &key)?;
                let (lender, email) = self.unmatched(kind, instance)?;
                Some((kind, instance.to_string(), lender, email))
            })
            .collect();
        if entries.is_empty() {
            return;
        }
        let me = self.self_id();
        let exists = |kind: ProviderKind, instance: &str| {
            self.settings.get().providers.get(&kind).is_some_and(|provider| provider.accounts.contains_key(instance))
        };
        let mut lendable = known;
        for (kind, instance, lender, email) in entries {
            let Some(current) = self.lender_for(kind) else { continue };
            if current == me || !exists(kind, &instance) {
                self.set_unmatched(kind, &instance, None);
                continue;
            }
            if lender != current {
                self.set_unmatched(kind, &instance, Some((&current, email.as_deref())));
            }
            let Some(want) = email else { continue };
            if !lendable.contains_key(&current) {
                let answer = self.lendable_on(&current).await;
                lendable.insert(current.clone(), answer);
            }
            let Some(account) = lendable
                .get(&current)
                .into_iter()
                .flatten()
                .flatten()
                .find(|account| account.provider == kind && account.email.as_deref().is_some_and(|email| same_email(email, &want)))
                .map(|account| account.account.clone())
            else {
                continue;
            };
            let _ = self.set_binding(kind, &instance, Some(&account));
            self.set_unmatched(kind, &instance, None);
            let lease = self.lease_for(kind, &instance, &account);
            let _ = self.borrow(&lease, true).await;
            state.account_identities.invalidate(&ProviderInstance { kind, instance: instance.clone() });
            tracing::info!(target: TARGET, provider = kind.as_str(), "the lender has the account now; borrowing it again");
        }
    }

    /// This machine is an agent's lender: every account of that agent here that borrowed stops, its loans go back, and
    /// the account loses the lent email when this machine has its own login of it (so the shared account maps to that
    /// one). Accounts of agents another machine lends keep borrowing.
    async fn drop_own_bindings(&self, state: &AppState) {
        for (key, account) in self.store.meta_list_prefix(BINDING_PREFIX).unwrap_or_default() {
            if account.is_empty() {
                continue;
            }
            let Some((kind, instance)) = parse_account_key(BINDING_PREFIX, &key) else { continue };
            if !self.lends(kind) {
                continue;
            }
            let instance = instance.to_string();
            let _ = self.set_binding(kind, &instance, None);
            let lease = lock(&self.leases).get(&(kind, instance.clone())).cloned();
            if let Some(lease) = lease {
                let _gate = lease.gate.lock().await;
                *lock(&lease.state) = LeaseState::default();
                lock(&self.leases).remove(&(kind, instance.clone()));
            }
            for loan in self.store.loans_open(LoanRole::Borrower).unwrap_or_default() {
                if loan.provider == kind && loan.local_instance.as_deref() == Some(instance.as_str()) {
                    let _ = self.store.loan_release(&loan.loan_id);
                    let _ = tokio::time::timeout(
                        STATUS_WAIT,
                        self.hub.call(&loan.peer, PeerLoginRelease::NAME, json!({ "loan_id": loan.loan_id })),
                    )
                    .await;
                }
            }
            self.forget_email_if_owned(kind, &instance);
            state.orchestrator.end_login_sessions(kind, &instance, true).await;
            state.account_identities.invalidate(&ProviderInstance { kind, instance });
            tracing::info!(target: TARGET, provider = kind.as_str(), "this machine shares its sign-ins now; an account here stopped borrowing");
        }
    }

    /// Loans and bindings of accounts removed here or past their bounded lease lifetime are let go (the lender stops
    /// pushing to them), and a lender lets go of loans that expired, whose provider opted out, whose peer paused/left,
    /// or whose local account was removed. Leases live in memory; the loans in the store are the record, so this also
    /// tidies what a restart left behind.
    async fn prune_removed(&self, state: &AppState) {
        let settings = self.settings.get();
        let now = Utc::now();
        let exists = |kind: ProviderKind, instance: &str| {
            instance == "default" || settings.providers.get(&kind).is_some_and(|provider| provider.accounts.contains_key(instance))
        };
        for loan in self.store.loans_open(LoanRole::Borrower).unwrap_or_default() {
            let expired = loan.expires_at.is_some_and(|at| at <= now);
            let removed = loan.local_instance.as_deref().is_some_and(|instance| !exists(loan.provider, instance));
            if !expired && !removed {
                continue;
            }
            self.release_borrower_lease(state, &loan).await;
            let _ =
                tokio::time::timeout(STATUS_WAIT, self.hub.call(&loan.peer, PeerLoginRelease::NAME, json!({ "loan_id": loan.loan_id })))
                    .await;
        }
        for prefix in [BINDING_PREFIX, UNMATCHED_PREFIX] {
            for (key, value) in self.store.meta_list_prefix(prefix).unwrap_or_default() {
                if !value.is_empty()
                    && let Some((kind, instance)) = parse_account_key(prefix, &key)
                    && !exists(kind, instance)
                {
                    let _ = self.store.meta_set(&key, "");
                    lock(&self.leases).remove(&(kind, instance.to_string()));
                }
            }
        }
        let membership = self.network.membership();
        let pruned_lender: Vec<(String, String)> = {
            let _borrow_guard = self.borrow_gate.lock().await;
            let mut pruned = Vec::new();
            for loan in self.store.loans_open(LoanRole::Lender).unwrap_or_default() {
                let expired = loan.expires_at.is_some_and(|at| at <= now);
                let peer_allowed = membership.as_ref().is_some_and(|m| {
                    m.projection().entry(&loan.peer).is_some_and(|e| e.removed.is_none() && !e.paused)
                        && self.network.policy_scopes(&loan.peer).contains(&Scope::MachineLogins)
                });
                if (expired || !exists(loan.provider, &loan.account) || !self.provider_lending_allowed(loan.provider) || !peer_allowed)
                    && self.store.loan_release(&loan.loan_id).unwrap_or(false)
                {
                    pruned.push((loan.peer, loan.loan_id));
                }
            }
            pruned
        };
        if self.network.is_enabled() {
            for (peer, loan_id) in pruned_lender {
                let _ =
                    tokio::time::timeout(STATUS_WAIT, self.hub.call(&peer, PeerLoginRelease::NAME, json!({ "loan_id": loan_id }))).await;
            }
        }
        self.stop_omp_if_unused().await;
    }
}

/// The part of the lender's limits that leaves it for `instance`: that account's entry only, labelled with it. The
/// global entry is the lender's default account, so it goes only when that is the lent account.
fn lent_usage(limits: UsageLimitsResult, instance: &ProviderInstance, lender_default: &str) -> UsageLimitsResult {
    let mut accounts: Vec<ProviderLimits> = limits
        .accounts
        .into_iter()
        .filter(|entry| entry.provider == instance.kind && entry.instance.as_deref() == Some(instance.instance.as_str()))
        .collect();
    if accounts.is_empty()
        && lender_default == instance.instance
        && let Some(mut global) = limits.providers.into_iter().find(|entry| entry.provider == instance.kind)
    {
        global.instance = Some(instance.instance.clone());
        accounts.push(global);
    }
    let refreshing = limits.refreshing.into_iter().filter(|kind| *kind == instance.kind).collect();
    UsageLimitsResult { providers: Vec::new(), refreshing, accounts, machines: Vec::new(), quota_sources: Vec::new() }
}

/// The lent account's entry in a lender's answer, and nothing else: never another account's limits.
fn lent_entry(result: UsageLimitsResult, kind: ProviderKind, account: &str) -> Option<ProviderLimits> {
    result.accounts.into_iter().find(|entry| entry.provider == kind && entry.instance.as_deref() == Some(account))
}

fn login_lend_supports(kind: ProviderKind) -> bool {
    broker_supports(kind)
}

fn claude_expires_within(stored: &login_lend::ClaudeStored, window_ms: i64) -> bool {
    stored.expires_at_ms.is_some_and(|expires| expires < Utc::now().timestamp_millis() + window_ms)
}

fn codex_expires_within(stored: &login_lend::CodexStored, window_ms: i64) -> bool {
    stored.expires_at.is_some_and(|expires| expires * 1000 < Utc::now().timestamp_millis() + window_ms)
}

// ---- the worker ----

/// The broker's watch (rotation, refresh ahead of expiry) and every member's catch-up after a move.
pub async fn run(state: AppState) {
    run_every(state, TICK).await
}

/// [`run`] with its own tick (the tests look every few hundred milliseconds).
pub async fn run_every(state: AppState, tick: Duration) {
    let Some(broker) = state.orchestrator.login_broker().cloned() else { return };
    let shutdown = state.shutdown.clone();
    let mut changes = state.network.subscribe_changes();
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = tokio::time::sleep(tick) => {}
            // A removal or the network turned off is acted on at once.
            _ = changes.recv() => {}
        }
        let Some(membership) = state.network.membership() else { continue };
        if membership.self_removed() {
            broker.forget_borrowed(&state).await;
            forget_pushed_secrets(&state);
            continue;
        }
        if !state.network.is_enabled() {
            broker.forget_borrowed(&state).await;
            continue;
        }
        broker.prune_removed(&state).await;
        if broker.lends_any() {
            broker.watch_lent(&state).await;
        }
        broker.rebind_borrowers(&state).await;
        broker.retry_failed_leases().await;
    }
}

/// A removed machine deletes every key other members pushed to it, and the references to them in its provider
/// environments (§2.5). Nothing to do when there are none.
fn forget_pushed_secrets(state: &AppState) {
    let store = match crate::secret_store::store_of(state) {
        Ok(store) => store,
        Err(error) => {
            tracing::warn!(target: TARGET, %error, "could not open the secret store to delete pushed keys");
            return;
        }
    };
    // The store first, outside the settings lock; then the references, against the settings saved at that moment.
    match store.delete_pushed() {
        Ok(deleted) if deleted.is_empty() => {}
        Ok(deleted) => {
            let unwired = state.settings.update(|current| {
                let mut next = current.clone();
                (crate::secret_store::unwire(&mut next, &deleted) > 0).then_some((next, ()))
            });
            if let Err(error) = unwired {
                tracing::warn!(target: TARGET, %error, "could not remove the references to pushed keys from settings");
            }
            tracing::info!(target: TARGET, deleted = deleted.len(), "this machine was removed; deleted the keys other machines pushed to it");
        }
        Err(error) => tracing::warn!(target: TARGET, %error, "could not delete the keys other machines pushed"),
    }
}

// ---- moving the broker ----

/// The effective lender of every lendable agent.
fn effective_lenders(broker: &LoginBroker) -> BTreeMap<ProviderKind, Option<String>> {
    LENDABLE_KINDS.into_iter().map(|kind| (kind, broker.lender_for(kind))).collect()
}

/// One agent whose lender a `login.broker.set` moved: `(agent, old lender, new lender)`.
type LenderChange = (ProviderKind, Option<String>, Option<String>);

/// Whether a member re-borrowed after a move, from its `peer.login.status`. A 0.27.3+ member says which lender each agent
/// follows and what it borrows each agent from; an older one only knows the default.
fn member_moved(status: &PeerLoginStatus, changes: &[LenderChange], new_default: &Option<MachineId>, old_default: &Option<String>) -> bool {
    if !status.lenders_by_kind.is_empty() || !status.borrowed_from_by_kind.is_empty() {
        return changes.iter().all(|(kind, old, new)| {
            status.lenders_by_kind.get(kind) == new.as_ref()
                && old.as_ref().is_none_or(|old| !status.borrowed_from_by_kind.get(kind).is_some_and(|peers| peers.contains(old)))
        });
    }
    status.broker == *new_default && old_default.as_ref().is_none_or(|old| !status.borrowed_from.contains(old))
}

/// `login.broker.set`: the new broker signs in first (the client runs that), then the register switches,
/// the online members borrow from the new broker, and only then does the old broker sign out.
///
/// Without `provider` this is the default lender, which every agent without a lender of its own follows. With it, the
/// lender of that agent only (`broker.kind:<kind>`); `machine_id: None` then removes the agent's own lender.
pub async fn set_broker(state: &AppState, params: LoginBrokerSetParams) -> Result<LoginBrokerSetResult, RpcError> {
    if let Some(kind) = params.provider
        && !broker_supports(kind)
    {
        return Err(RpcError::invalid_params(format!(
            "{} sign-ins can't be shared from another machine. Choose a lender for Claude Code, Codex or omp.",
            kind.display_name()
        )));
    }
    let broker = state
        .orchestrator
        .login_broker()
        .cloned()
        .ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "The machine network is unavailable on this machine."))?;
    let network = &state.network;
    let membership =
        network.membership().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "The machine network is unavailable on this machine."))?;
    let me = broker.self_id();
    let (register, choice_register) = match params.provider {
        Some(kind) => (lender_register(kind), lender_choice_register(kind)),
        None => ("broker".to_string(), CHOICE_REGISTER.to_string()),
    };
    // What the register names now: the agent's own lender (none when it follows the default), or the default.
    let old = match params.provider {
        Some(kind) => own_lender(&membership.projection(), kind),
        None => broker.broker_id(),
    };
    let old_default = broker.broker_id();
    let before = effective_lenders(&broker);
    let via = params.via.unwrap_or(LenderVia::Manual);
    // The choice is recorded next to the register: a lender picked here (0.27.2+) is deliberate, so new setups
    // borrow from it; a `broker` without it is a legacy lender (see `usable_for_new`).
    let choice = |machine_id: &Option<MachineId>| match machine_id {
        Some(id) => json!({ "machine_id": id, "via": via }),
        None => json!({}),
    };
    if old == params.machine_id {
        // Picking the current lender again by hand makes a legacy one deliberate (never auto-enables `allow.*.logins`).
        if old.is_some() {
            let op = membership.set(&choice_register, choice(&old)).map_err(|error| RpcError::new(codes::CONFLICT, error.to_string()))?;
            network.publish_ops(vec![op]);
            network.wake();
        }
        return Ok(LoginBrokerSetResult { status: broker.status(state).await, ..Default::default() });
    }
    // The new broker must be able to lend something (that agent, with `provider`), or every member would lose its sign-in.
    if let Some(target) = &params.machine_id {
        if !membership.projection().is_member(target) {
            return Err(RpcError::not_found("machine"));
        }
        let name = broker.member_name(target);
        let (lendable, omp_allowed) = if *target == me {
            (broker.lendable(state).await, broker.provider_lending_allowed(ProviderKind::Omp))
        } else {
            let offline = || {
                let message = format!("{name} did not answer. Bring it online, then share its sign-ins.");
                RpcError::new(codes::NOT_AVAILABLE, message.clone())
                    .with_problem(&Problem::new(ProblemKind::Offline, message).with_subject(name.clone()))
            };
            let value = tokio::time::timeout(STATUS_WAIT, broker.hub.call(target, PeerLoginStatusMethod::NAME, Value::Null))
                .await
                .map_err(|_| offline())?
                .map_err(|failure| match failure {
                    CallFailure::Remote(error) if error.code == codes::METHOD_NOT_FOUND => {
                        let message = format!("{name} needs a newer Koko to share its sign-ins. Update it from Settings → Machines.");
                        RpcError::new(codes::NOT_AVAILABLE, message.clone()).with_problem(&Problem::new(ProblemKind::UpdateNeeded, message))
                    }
                    CallFailure::Offline(_) | CallFailure::Gone(_) => offline(),
                    other => RpcError::new(codes::NOT_AVAILABLE, other.to_string()),
                })?;
            // Only a 0.27.3+ lender serves an agent it lends on its own; an older one only serves as the default.
            let knows_agents =
                broker.hub.members().into_iter().any(|member| {
                    member.id == *target && member.features.iter().any(|feature| feature == features::LOGIN_BROKER_PER_KIND_V1)
                });
            if params.provider.is_some() && !knows_agents {
                let message =
                    format!("{name} needs a newer Koko to share one agent's sign-in on its own. Update it from Settings → Machines.");
                return Err(
                    RpcError::new(codes::NOT_AVAILABLE, message.clone()).with_problem(&Problem::new(ProblemKind::UpdateNeeded, message))
                );
            }
            let status = serde_json::from_value::<PeerLoginStatus>(value).unwrap_or_default();
            let omp_allowed = status.lendable_kinds.contains(&ProviderKind::Omp);
            (status.lendable, omp_allowed)
        };
        match params.provider {
            Some(ProviderKind::Omp) if !omp_allowed => {
                return Err(RpcError::new(
                    codes::FORBIDDEN,
                    format!("{name} has not enabled omp sign-in lending. Enable Logins and omp allow_lending on {name} first."),
                ));
            }
            Some(ProviderKind::Omp) => {}
            Some(kind) if !lendable.iter().any(|account| account.provider == kind) => {
                let harness = kind.display_name();
                return Err(RpcError::new(
                    codes::NOT_AVAILABLE,
                    format!("{name} isn't signed in to {harness}. Sign in to {harness} on {name} first, then share it."),
                ));
            }
            Some(_) => {}
            None if lendable.is_empty() => {
                return Err(RpcError::new(
                    codes::NOT_AVAILABLE,
                    format!("{name} is not signed in to anything it could share. Sign in on {name} first, then share its sign-ins."),
                ));
            }
            None => {}
        }
    }
    let op = membership
        .set(&register, params.machine_id.clone().map_or(Value::String(String::new()), Value::String))
        .map_err(|error| RpcError::new(codes::CONFLICT, error.to_string()))?;
    let chosen =
        membership.set(&choice_register, choice(&params.machine_id)).map_err(|error| RpcError::new(codes::CONFLICT, error.to_string()))?;
    network.publish_ops(vec![op, chosen]);
    network.wake();

    let after = effective_lenders(&broker);
    let changes: Vec<LenderChange> = after
        .iter()
        .filter(|(kind, new)| before.get(kind) != Some(new))
        .map(|(kind, new)| (*kind, before.get(kind).cloned().flatten(), new.clone()))
        .collect();
    let new_default = broker.broker_id();

    let mut result = LoginBrokerSetResult::default();
    let mut notes: Vec<String> = Vec::new();
    let others: Vec<MemberView> = broker.hub.members().into_iter().filter(|member| !member.is_self).collect();
    let members: Vec<String> = others.iter().map(|member| member.id.clone()).collect();
    // This machine re-borrows at once; the others do the same within a tick of hearing the register.
    broker.rebind_borrowers(state).await;
    let deadline = tokio::time::Instant::now() + REBIND_WAIT;
    let mut pending: Vec<String> = Vec::new();
    let mut older: Vec<String> = Vec::new();
    for member in &others {
        let knows_agents = member.features.iter().any(|feature| feature == features::LOGIN_BROKER_PER_KIND_V1);
        match broker.hub.target(&member.id) {
            // An older Koko can't follow an agent's own lender: it keeps borrowing from the default.
            Some(target)
                if target.online && !target.paused && params.provider.is_some() && !member.features.is_empty() && !knows_agents =>
            {
                older.push(member.name.clone());
                result.offline.push(member.id.clone());
            }
            Some(target) if target.online && !target.paused => pending.push(member.id.clone()),
            _ => result.offline.push(member.id.clone()),
        }
    }
    if let (false, Some(kind)) = (older.is_empty(), params.provider) {
        notes.push(format!(
            "{} need a newer Koko to use another machine for {}; they keep using the default until they are updated.",
            older.join(", "),
            kind.display_name()
        ));
    }
    while !pending.is_empty() && tokio::time::Instant::now() < deadline {
        let mut still = Vec::new();
        for id in pending {
            let rebound = match tokio::time::timeout(STATUS_WAIT, broker.hub.call(&id, PeerLoginStatusMethod::NAME, Value::Null)).await {
                Ok(Ok(value)) => serde_json::from_value::<PeerLoginStatus>(value)
                    .map(|status| member_moved(&status, &changes, &new_default, &old_default))
                    .unwrap_or(false),
                // A member that does not know the broker (an older Koko) has nothing to move.
                Ok(Err(CallFailure::Remote(error))) if error.code == codes::METHOD_NOT_FOUND => true,
                _ => false,
            };
            if rebound {
                result.rebound.push(id);
            } else {
                still.push(id);
            }
        }
        pending = still;
        if !pending.is_empty() {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
    result.offline.extend(pending);

    if params.sign_out_old {
        // Each old lender signs out of the agents it no longer lends, and only those.
        let mut olds: Vec<(String, Vec<ProviderKind>)> = Vec::new();
        for (kind, old, _) in &changes {
            let Some(old) = old else { continue };
            match olds.iter_mut().find(|(id, _)| id == old) {
                Some((_, kinds)) => kinds.push(*kind),
                None => olds.push((old.clone(), vec![*kind])),
            }
        }
        for (old, kinds) in olds {
            // The old broker signs out only after the others re-borrowed, and only once it has heard of the move itself.
            let heard = old == me || result.rebound.contains(&old);
            let still_lends = after.values().any(|lender| lender.as_deref() == Some(old.as_str()));
            let knows_agents = old == me
                || others
                    .iter()
                    .any(|member| member.id == old && member.features.iter().any(|feature| feature == features::LOGIN_BROKER_PER_KIND_V1));
            if !heard {
                notes.push("The old machine kept its sign-ins: it was offline, or had not heard of the change yet.".into());
            } else if result.rebound.is_empty() && members.iter().any(|id| *id != old) && !result.offline.is_empty() {
                notes.push("The old machine kept its sign-ins because no machine had borrowed from the new one yet.".into());
            } else if still_lends && !knows_agents {
                // An older Koko would sign out of everything, also the agents it still lends.
                notes.push("The old machine kept its sign-ins: it still shares another agent's sign-in and needs a newer Koko to sign out of one agent only.".into());
            } else if old == me {
                let released = broker.serve_release_all(state, PeerLoginReleaseAllParams { sign_out: true, providers: kinds }).await;
                result.old_signed_out.extend(released.signed_out);
            } else {
                let providers = if knows_agents { kinds } else { Vec::new() };
                match broker.hub.call(&old, PeerLoginReleaseAll::NAME, json!({ "sign_out": true, "providers": providers })).await {
                    Ok(value) => {
                        result.old_signed_out.extend(
                            serde_json::from_value::<PeerLoginReleaseAllResult>(value)
                                .map(|released| released.signed_out)
                                .unwrap_or_default(),
                        );
                    }
                    Err(failure) => notes.push(format!("The old machine was not asked to sign out: {failure}")),
                }
            }
        }
    }
    if !notes.is_empty() {
        result.note = Some(notes.join(" "));
    }
    result.status = broker.status(state).await;
    Ok(result)
}

// ---- rings for a bound account ----

#[async_trait]
impl crate::usage::BoundUsage for LoginBroker {
    /// A bound account has no login of its own to read: the broker reads the plan limits and this asks for them.
    async fn read(&self, kind: ProviderKind, instance: &str) -> Option<Result<ProviderLimits, koko_drivers::claude::UsageUnread>> {
        let account = self.binding(kind, instance)?;
        let unread = |detail: String| koko_drivers::claude::UsageUnread { reason: LimitsStale::Unavailable, retry_at: None, detail };
        let Some(broker_id) = self.lender_for(kind).filter(|id| *id != self.self_id()) else {
            return Some(Err(unread("no machine shares its sign-ins".into())));
        };
        let params = serde_json::to_value(PeerLoginUsageParams { provider: kind, account: account.clone() }).unwrap_or_default();
        let value = match self.hub.call(&broker_id, PeerLoginUsage::NAME, params).await {
            Ok(value) => value,
            Err(failure) => return Some(Err(unread(failure.to_string()))),
        };
        let Ok(result) = serde_json::from_value::<UsageLimitsResult>(value) else { return Some(Err(unread("unreadable answer".into()))) };
        Some(match lent_entry(result, kind, &account) {
            Some(entry) if !entry.limits.is_empty() => Ok(entry),
            _ => Err(unread("the machine that shares this sign-in has no limits for this account yet".into())),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contexts_bind_loan_machines_and_harness() {
        let a = login_context("loan", "broker", "me", ProviderKind::ClaudeCode);
        assert_ne!(a, login_context("loan2", "broker", "me", ProviderKind::ClaudeCode));
        assert_ne!(a, login_context("loan", "other", "me", ProviderKind::ClaudeCode));
        assert_ne!(a, login_context("loan", "broker", "you", ProviderKind::ClaudeCode));
        assert_ne!(a, login_context("loan", "broker", "me", ProviderKind::Codex));
    }

    #[test]
    fn broker_errors_read_as_sentences_a_person_acts_on() {
        let offline = BrokerError::Offline("VPS".into());
        assert_eq!(offline.message(ProviderKind::ClaudeCode), "Claude Code signs in through VPS, which is offline · Sign in here instead");
        assert_eq!(offline.state(), BrokerLoginState::BrokerOffline);
        assert!(BrokerError::NoBroker.message(ProviderKind::Codex).contains("Choose one with Share this machine’s sign-ins"));
        assert!(BrokerError::Unsupported("VPS".into()).message(ProviderKind::Codex).contains("Update it"));
        assert_eq!(
            BrokerError::NotSignedIn("Claude is not signed in on VPS. Sign in on VPS first.".into()).state(),
            BrokerLoginState::BrokerNotSignedIn
        );
    }

    #[test]
    fn a_legacy_lender_is_usable_for_new_setups_only_while_it_is_always_on() {
        // Chosen by hand or through the always-on offer: always usable, whatever its week looked like.
        assert_eq!(usable_for_new("MacBook", Some(LenderVia::Manual), Some(0.2), false), (true, None));
        assert_eq!(usable_for_new("MacBook", Some(LenderVia::AlwaysOn), None, false), (true, None));
        // Legacy and always on: still usable.
        assert_eq!(usable_for_new("vps", None, Some(0.95), false), (true, None));
        // Legacy, a laptop that sleeps, or not seen long enough: not for new setups, and the reason says so.
        let (usable, reason) = usable_for_new("MacBook", None, Some(0.4), false);
        assert!(!usable);
        let reason = reason.unwrap();
        assert!(reason.starts_with("MacBook shared its sign-ins before Koko 0.27.2, and it isn't always on"), "{reason}");
        assert!(!reason.contains("broker") && reason.len() < 240, "{reason}");
        let (usable, reason) = usable_for_new("MacBook", None, None, false);
        assert!(!usable && reason.unwrap().contains("can't tell yet whether it stays on"));
        // This machine lending to itself is never refused here.
        assert_eq!(usable_for_new("pc", None, None, true), (true, None));
    }

    #[test]
    fn a_lenders_refusal_reads_as_which_refusal_it_was() {
        let parties = || Parties { lender: "kdi-vps".into(), here: "MacBook".into() };
        let with = |code, message: &str, subject: Option<&str>| {
            let error = RpcError::new(code, message);
            match subject {
                Some(subject) => error.with_problem(&Problem::new(ProblemKind::Permission, message).with_subject(subject)),
                None => error,
            }
        };
        assert_eq!(
            refusal_of(&with(codes::FORBIDDEN, "missing scope: machine:logins", None), "kdi-vps", parties, false),
            BrokerError::Refused(parties())
        );
        assert_eq!(refusal_of(&with(codes::FORBIDDEN, "x", Some(LOGINS_OFF)), "kdi-vps", parties, false), BrokerError::Refused(parties()));
        assert_eq!(
            refusal_of(&with(codes::FORBIDDEN, "missing scope: machine:logins", None), "kdi-vps", parties, true),
            BrokerError::Paused(parties())
        );
        // Older lenders: a machine they don't know, and "not the broker".
        assert_eq!(
            refusal_of(&with(codes::FORBIDDEN, "missing scope: machine:peer", None), "kdi-vps", parties, false),
            BrokerError::UnknownMachine(parties())
        );
        assert_eq!(
            refusal_of(&with(codes::NOT_AVAILABLE, "This machine is not the login broker.", None), "kdi-vps", parties, false),
            BrokerError::NotLender(parties())
        );
        // Newer lenders name it.
        assert_eq!(
            refusal_of(&with(codes::NOT_AVAILABLE, "kdi-vps no longer …", Some(NOT_LENDER)), "kdi-vps", parties, false),
            BrokerError::NotLender(parties())
        );
        assert_eq!(
            refusal_of(&with(codes::NOT_FOUND, "…", Some(UNKNOWN_MACHINE)), "kdi-vps", parties, false),
            BrokerError::UnknownMachine(parties())
        );
        assert_eq!(
            refusal_of(&with(codes::METHOD_NOT_FOUND, "method not found: peer.login.borrow", None), "kdi-vps", parties, false),
            BrokerError::Unsupported("kdi-vps".into())
        );
        assert_eq!(
            refusal_of(
                &with(codes::NOT_AVAILABLE, "Claude is not signed in on kdi-vps. Sign in on kdi-vps first.", None),
                "kdi-vps",
                parties,
                false
            ),
            BrokerError::NotSignedIn("Claude is not signed in on kdi-vps. Sign in on kdi-vps first.".into())
        );
    }

    #[test]
    fn a_failed_borrow_names_both_machines_and_offers_signing_in_here() {
        let here = Borrower { machine_id: "m-mac".into(), name: "MacBook".into(), instance: Some("a1".into()) };
        let refused = BrokerError::Refused(Parties { lender: "kdi-vps".into(), here: "MacBook".into() });
        assert_eq!(
            refused.message(ProviderKind::ClaudeCode),
            "kdi-vps doesn't let other machines use its sign-ins. Choose Share this machine’s sign-ins for kdi-vps in Settings → Accounts, or sign in on MacBook instead."
        );
        let error = refused.rpc_error(ProviderKind::ClaudeCode, &here);
        assert_eq!(error.code, codes::FORBIDDEN);
        let problem = error.problem().unwrap();
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Permission, Some(LOGIN_BORROW_SUBJECT)));
        assert_eq!(problem.title.as_deref(), Some("Couldn't use kdi-vps's sign-in"));
        assert_eq!(problem.hint.as_deref(), Some(error.message.as_str()));
        let action = problem.action.unwrap();
        assert_eq!((action.id.as_str(), action.label.as_str()), (SIGN_IN_HERE_ACTION, "Sign in on MacBook instead"));
        assert_eq!(action.params.unwrap(), json!({ "machine_id": "m-mac", "provider": "claude-code", "instance": "a1" }));
        // Offline is retried; it doesn't undo a bind.
        let offline = BrokerError::Offline("kdi-vps".into());
        assert_eq!(offline.problem(ProviderKind::Codex, &here).secondary.map(|action| action.id), Some("retry".into()));
        assert!(!offline.refuses_binding() && refused.refuses_binding());
        // No sentence on this path says "broker".
        let parties = Parties { lender: "kdi-vps".into(), here: "MacBook".into() };
        for error in [
            BrokerError::NoBroker,
            BrokerError::IsSelf,
            BrokerError::Offline("kdi-vps".into()),
            BrokerError::Unsupported("kdi-vps".into()),
            BrokerError::Refused(parties.clone()),
            BrokerError::Paused(parties.clone()),
            BrokerError::NotLender(parties.clone()),
            BrokerError::UnknownMachine(parties.clone()),
            BrokerError::WrongAccount { parties: parties.clone(), email: "me@example.com".into() },
            BrokerError::Unmatched { parties: parties.clone(), email: Some("me@example.com".into()) },
            BrokerError::Unmatched { parties, email: None },
            BrokerError::Left,
        ] {
            let message = error.message(ProviderKind::ClaudeCode);
            assert!(!message.to_lowercase().contains("broker"), "{message}");
            // No screen has a Logins switch any more.
            assert!(!message.contains("Turn on Logins"), "{message}");
        }
        // Settings → Machines has no sign-in sharing controls: sharing is chosen on the Accounts page.
        for error in
            [BrokerError::NoBroker, refused.clone(), BrokerError::NotLender(Parties { lender: "kdi-vps".into(), here: "MacBook".into() })]
        {
            let message = error.message(ProviderKind::ClaudeCode);
            assert!(message.contains("Settings → Accounts") && !message.contains("Settings → Machines"), "{message}");
        }
        assert!(BrokerError::NoBroker.message(ProviderKind::ClaudeCode).contains("Share this machine’s sign-ins"));
    }

    #[test]
    fn only_the_lent_accounts_limits_leave_the_lender_and_never_another_accounts() {
        let entry = |instance: Option<&str>, used: f64| ProviderLimits {
            provider: ProviderKind::ClaudeCode,
            limits: vec![UsageLimit { name: "5-hour".into(), used_percent: used, window_minutes: Some(300), resets_at: None }],
            updated_at: None,
            source: None,
            plan: None,
            stale: None,
            retry_at: None,
            instance: instance.map(str::to_string),
            account_key: None,
            machine_id: None,
            machine_name: None,
            pooled_from: Vec::new(),
            reset_credits: None,
        };
        let all = || UsageLimitsResult {
            providers: vec![entry(None, 90.0)],
            refreshing: vec![],
            accounts: vec![entry(Some("other"), 50.0), entry(Some("lent"), 10.0)],
            machines: Vec::new(),
            quota_sources: Vec::new(),
        };
        let instance = |id: &str| ProviderInstance { kind: ProviderKind::ClaudeCode, instance: id.into() };
        let out = lent_usage(all(), &instance("lent"), "default");
        assert!(out.providers.is_empty());
        let shown: Vec<(Option<String>, f64)> = out.accounts.iter().map(|e| (e.instance.clone(), e.limits[0].used_percent)).collect();
        assert_eq!(shown, vec![(Some("lent".into()), 10.0)]);
        // The global entry is the lender's default account: it leaves only when that is the lent one.
        let no_accounts = || UsageLimitsResult { accounts: vec![], ..all() };
        assert!(lent_usage(no_accounts(), &instance("default"), "other").accounts.is_empty());
        assert_eq!(lent_usage(no_accounts(), &instance("default"), "default").accounts[0].instance.as_deref(), Some("default"));
        // The borrower takes the lent account's own entry, or nothing.
        assert!(lent_entry(no_accounts(), ProviderKind::ClaudeCode, "lent").is_none());
        assert!(lent_entry(all(), ProviderKind::Codex, "lent").is_none());
        assert_eq!(lent_entry(all(), ProviderKind::ClaudeCode, "lent").unwrap().limits[0].used_percent, 10.0);
    }

    #[test]
    fn a_retry_asks_the_lender_again_unless_it_was_only_offline() {
        let held = |error: BrokerError, expires_in_ms: i64| LeaseState {
            login: Some(BorrowedLogin::Claude { access_token: "t".into(), expires_at_ms: None }),
            expires_at: Utc.timestamp_millis_opt(Utc::now().timestamp_millis() + expires_in_ms).single(),
            last_error: Some(error),
            ..Default::default()
        };
        assert!(!renew_on_retry(&held(BrokerError::Offline("vps".into()), 3_600_000)), "a valid held token keeps working");
        assert!(renew_on_retry(&held(BrokerError::Offline("vps".into()), 10_000)), "a dying one is renewed");
        let parties = Parties { lender: "vps".into(), here: "pc".into() };
        assert!(renew_on_retry(&held(BrokerError::Refused(parties), 3_600_000)), "a refusal is asked again");
        assert!(renew_on_retry(&LeaseState::default()));
    }

    #[test]
    fn the_choice_counts_only_for_the_lender_it_names() {
        let mut projection = super::super::ops::Projection::default();
        let register = |value: Value| super::super::ops::Register { value, lamport: 1, signer: "m1".into(), op_id: "op".into() };
        assert_eq!(chosen_in(&projection, "vps"), None);
        projection.registers.insert(CHOICE_REGISTER.into(), register(json!({ "machine_id": "vps", "via": "always_on" })));
        assert_eq!(chosen_in(&projection, "vps"), Some(LenderVia::AlwaysOn));
        assert_eq!(chosen_in(&projection, "mac"), None, "a choice of another machine is not this lender's");
        projection.registers.insert(CHOICE_REGISTER.into(), register(json!({})));
        assert_eq!(chosen_in(&projection, "vps"), None);
    }

    /// A projection with `vps`, `mac` and `pc` as members.
    fn members() -> super::super::ops::Projection {
        let mut projection = super::super::ops::Projection::default();
        for id in ["vps", "mac", "pc"] {
            projection.machines.insert(
                id.into(),
                super::super::ops::MachineEntry {
                    descriptor: MachineDescriptor {
                        machine_id: id.into(),
                        name: id.into(),
                        os: "linux".into(),
                        signing_key: String::new(),
                        sealing_key: String::new(),
                        ts_node_id: None,
                        ts_name: None,
                        port: None,
                    },
                    paused: false,
                    added_by: None,
                    added_via: None,
                    added_at: Utc::now(),
                    add_op: String::new(),
                    removed: None,
                },
            );
        }
        projection
    }

    fn set(projection: &mut super::super::ops::Projection, key: &str, value: Value) {
        projection.registers.insert(key.into(), super::super::ops::Register { value, lamport: 1, signer: "vps".into(), op_id: key.into() });
    }

    #[test]
    fn an_agent_follows_its_own_lender_and_else_the_default() {
        let mut projection = members();
        assert_eq!(effective_lender(&projection, ProviderKind::Codex), None);
        set(&mut projection, "broker", json!("vps"));
        set(&mut projection, CHOICE_REGISTER, json!({ "machine_id": "vps", "via": "always_on" }));
        for kind in LENDABLE_KINDS {
            assert_eq!(effective_lender(&projection, kind).as_deref(), Some("vps"));
        }
        // Codex from the Mac; the others keep the default.
        set(&mut projection, &lender_register(ProviderKind::Codex), json!("mac"));
        set(&mut projection, &lender_choice_register(ProviderKind::Codex), json!({ "machine_id": "mac", "via": "manual" }));
        assert_eq!(effective_lender(&projection, ProviderKind::Codex).as_deref(), Some("mac"));
        assert_eq!(effective_lender(&projection, ProviderKind::ClaudeCode).as_deref(), Some("vps"));
        assert_eq!(chosen_for(&projection, Some(ProviderKind::Codex), "mac"), Some(LenderVia::Manual));
        assert_eq!(chosen_for(&projection, Some(ProviderKind::ClaudeCode), "vps"), Some(LenderVia::AlwaysOn));
        assert_eq!(chosen_for(&projection, None, "vps"), Some(LenderVia::AlwaysOn));
        // An agent's own lender without a recorded choice is a legacy one, whatever the default's choice says.
        set(&mut projection, &lender_choice_register(ProviderKind::Codex), json!({}));
        assert_eq!(chosen_for(&projection, Some(ProviderKind::Codex), "mac"), None);
        // Only lendable agents take one: a register for Cursor is ignored.
        set(&mut projection, &lender_register(ProviderKind::Cursor), json!("mac"));
        assert_eq!(effective_lender(&projection, ProviderKind::Cursor).as_deref(), Some("vps"));
        // Cleared (empty), or naming a machine that left: the default again.
        set(&mut projection, &lender_register(ProviderKind::Codex), json!(""));
        assert_eq!(effective_lender(&projection, ProviderKind::Codex).as_deref(), Some("vps"));
        set(&mut projection, &lender_register(ProviderKind::Codex), json!("gone"));
        assert_eq!(effective_lender(&projection, ProviderKind::Codex).as_deref(), Some("vps"));
        // No default: only the agent with its own lender has one.
        set(&mut projection, &lender_register(ProviderKind::Codex), json!("mac"));
        set(&mut projection, "broker", json!(""));
        assert_eq!(effective_lender(&projection, ProviderKind::Codex).as_deref(), Some("mac"));
        assert_eq!(effective_lender(&projection, ProviderKind::ClaudeCode), None);
    }

    #[test]
    fn the_registers_of_an_agents_lender_are_any_members_to_set() {
        assert!(super::super::ops::register_is_valid(&lender_register(ProviderKind::Codex), "m2"));
        assert!(super::super::ops::register_is_valid(&lender_choice_register(ProviderKind::ClaudeCode), "m2"));
    }

    #[test]
    fn a_member_has_moved_once_each_moved_agent_borrows_from_its_new_lender() {
        let codex_moved: Vec<LenderChange> = vec![(ProviderKind::Codex, Some("vps".into()), Some("mac".into()))];
        let status = |lenders: &[(ProviderKind, &str)], borrowed: &[(ProviderKind, &str)]| {
            let mut status = PeerLoginStatus {
                broker: Some("vps".into()),
                lenders_by_kind: lenders.iter().map(|(kind, id)| (*kind, id.to_string())).collect(),
                ..Default::default()
            };
            for (kind, peer) in borrowed {
                status.borrowed_from_by_kind.entry(*kind).or_default().push(peer.to_string());
                status.borrowed_from.push(peer.to_string());
            }
            status
        };
        let default = Some("vps".to_string());
        // Still borrowing Claude from the VPS is fine; Codex must come from the Mac.
        let moved = status(&[(ProviderKind::Codex, "mac"), (ProviderKind::ClaudeCode, "vps")], &[(ProviderKind::ClaudeCode, "vps")]);
        assert!(member_moved(&moved, &codex_moved, &default, &default));
        let not_heard = status(&[(ProviderKind::Codex, "vps")], &[]);
        assert!(!member_moved(&not_heard, &codex_moved, &default, &default));
        let still_borrowing = status(&[(ProviderKind::Codex, "mac")], &[(ProviderKind::Codex, "vps")]);
        assert!(!member_moved(&still_borrowing, &codex_moved, &default, &default));
        // An older member only knows the default.
        let older = PeerLoginStatus { broker: Some("mac".into()), borrowed_from: vec!["vps".into()], ..Default::default() };
        let mac = Some("mac".to_string());
        assert!(!member_moved(&older, &[], &mac, &default));
        let older = PeerLoginStatus { broker: Some("mac".into()), ..Default::default() };
        assert!(member_moved(&older, &[], &mac, &default));
    }

    #[test]
    fn a_rotation_is_a_changed_fingerprint_and_a_first_sight_is_not() {
        assert_ne!(fingerprint("old"), fingerprint("new"));
        assert_eq!(fingerprint("same"), fingerprint("same"));
    }

    #[test]
    fn bound_loan_expiry_caps_unlimited_and_long_tokens() {
        let now = Utc::now();
        let unlimited = bound_loan_expiry(now, None);
        assert_eq!(unlimited, now + chrono::TimeDelta::seconds(MAX_LOAN_TTL_SECS));
        let long_codex = now + chrono::TimeDelta::days(10);
        assert_eq!(bound_loan_expiry(now, Some(long_codex)), now + chrono::TimeDelta::seconds(MAX_LOAN_TTL_SECS));
        let short_claude = now + chrono::TimeDelta::minutes(30);
        assert_eq!(bound_loan_expiry(now, Some(short_claude)), short_claude);
    }

    #[tokio::test]
    async fn k05_broker_opt_in_replay_ttl_revocation_and_secrets_guards() {
        let root = std::env::temp_dir().join(format!("koko-broker-k05-{}", Uuid::now_v7()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = crate::state::AppState::initialize(&paths).unwrap();
        let broker = state.orchestrator.login_broker().cloned().unwrap();
        let membership = state.network.membership().unwrap();
        let info = crate::network::membership::SelfInfo {
            name: "lender".into(),
            os: std::env::consts::OS.into(),
            ts_node_id: None,
            ts_name: None,
            port: None,
        };
        membership.genesis("owner", "tailnet", &info).unwrap();

        let peer_keys = super::super::keys::MachineKeys::generate();
        let peer_id = Uuid::now_v7().to_string();
        membership
            .add(
                MachineDescriptor {
                    machine_id: peer_id.clone(),
                    name: "borrower".into(),
                    os: "linux".into(),
                    signing_key: peer_keys.signing_public_b64(),
                    sealing_key: peer_keys.sealing_public_b64(),
                    ts_node_id: None,
                    ts_name: None,
                    port: None,
                },
                JoinVia::Auto,
            )
            .unwrap();
        let other_keys = super::super::keys::MachineKeys::generate();
        let other_id = Uuid::now_v7().to_string();
        membership
            .add(
                MachineDescriptor {
                    machine_id: other_id.clone(),
                    name: "other".into(),
                    os: "linux".into(),
                    signing_key: other_keys.signing_public_b64(),
                    sealing_key: other_keys.sealing_public_b64(),
                    ts_node_id: None,
                    ts_name: None,
                    port: None,
                },
                JoinVia::Auto,
            )
            .unwrap();

        let me = membership.machine_id();
        membership.set("broker", json!(me)).unwrap();

        // Write a mock Codex credential in isolated CODEX_HOME so no real CLI / network is needed.
        let codex_home = root.join("codex-home");
        std::fs::create_dir_all(&codex_home).unwrap();
        let exp = (Utc::now() + chrono::TimeDelta::days(10)).timestamp();
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!(r#"{{"exp":{exp}}}"#).as_bytes());
        let jwt = format!("{header}.{payload}.sig");
        std::fs::write(
            codex_home.join("auth.json"),
            json!({
                "tokens": {
                    "access_token": jwt,
                    "account_id": "acct-1",
                    "id_token": format!("{header}.{}.sig", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"email":"user@example.com"}"#))
                }
            })
            .to_string(),
        )
        .unwrap();
        let mut settings = state.settings.get();
        settings
            .providers
            .entry(ProviderKind::Codex)
            .or_default()
            .env
            .insert("CODEX_HOME".into(), codex_home.to_string_lossy().into_owned());
        state.settings.set(settings).unwrap();

        // 1. Both per-provider allow_lending and per-machine allow.<me>.logins default to false.
        assert!(!state.network.policy_scopes(&peer_id).contains(&Scope::MachineLogins));
        assert!(!state.network.policy_scopes(&peer_id).contains(&Scope::MachineSecrets));
        let borrow_params = PeerLoginBorrowParams { provider: ProviderKind::Codex, account: "default".into(), loan_id: None };
        let err = broker.serve_borrow(&state, &peer_id, borrow_params.clone()).await.unwrap_err();
        assert_eq!(err.code, codes::FORBIDDEN);
        assert!(broker.lendable(&state).await.is_empty());

        // Enable provider lending only -> still blocked until allow.<me>.logins is enabled.
        state
            .settings
            .update(|s| {
                let mut next = s.clone();
                next.providers.entry(ProviderKind::Codex).or_default().allow_lending = true;
                Some((next, ()))
            })
            .unwrap();
        let err = broker.serve_borrow(&state, &peer_id, borrow_params.clone()).await.unwrap_err();
        assert_eq!(err.code, codes::FORBIDDEN);

        // Enable allow.<me>.logins -> borrow succeeds with bounded <= 8h TTL.
        membership.set(&format!("allow.{me}.logins"), json!(true)).unwrap();
        let res = broker.serve_borrow(&state, &peer_id, borrow_params.clone()).await.unwrap();
        let exp_at = res.expires_at.expect("bounded expiry");
        assert!(exp_at <= Utc::now() + chrono::TimeDelta::seconds(MAX_LOAN_TTL_SECS + 5));

        // 2. Visible loan inventory reflects loan, expiry, and generation.
        let status = broker.status(&state).await;
        assert_eq!(status.loans.len(), 1);
        assert_eq!(status.loans[0].loan_id, res.loan_id);
        assert_eq!(status.loans[0].expires_at, Some(exp_at));
        assert_eq!(status.loans[0].generation, Some(1));

        // 3. Cross-peer / wrong-account loan_id replay is forbidden.
        let stolen = broker
            .serve_borrow(
                &state,
                &other_id,
                PeerLoginBorrowParams { provider: ProviderKind::Codex, account: "default".into(), loan_id: Some(res.loan_id.clone()) },
            )
            .await
            .unwrap_err();
        assert_eq!(stolen.code, codes::FORBIDDEN);

        let wrong_account = broker
            .serve_borrow(
                &state,
                &peer_id,
                PeerLoginBorrowParams { provider: ProviderKind::Codex, account: "other-acct".into(), loan_id: Some(res.loan_id.clone()) },
            )
            .await
            .unwrap_err();
        assert_eq!(wrong_account.code, codes::FORBIDDEN);

        // 4. Paused peer is rejected cleanly.
        membership.set(&format!("machine.{peer_id}.paused"), json!(true)).unwrap();
        let paused_err = broker.serve_borrow(&state, &peer_id, borrow_params.clone()).await.unwrap_err();
        assert_eq!(paused_err.code, codes::FORBIDDEN);
        membership.set(&format!("machine.{peer_id}.paused"), json!(false)).unwrap();

        // 5. Explicit revocation revokes the loan and blocks replay of the revoked loan_id.
        let bad_revoke = broker.revoke(&state, LoginBrokerRevokeParams::default()).await.unwrap_err();
        assert_eq!(bad_revoke.code, codes::INVALID_PARAMS);
        let revoked =
            broker.revoke(&state, LoginBrokerRevokeParams { loan_id: Some(res.loan_id.clone()), ..Default::default() }).await.unwrap();
        assert_eq!(revoked.released, 1);
        let replay = broker
            .serve_borrow(
                &state,
                &peer_id,
                PeerLoginBorrowParams { provider: ProviderKind::Codex, account: "default".into(), loan_id: Some(res.loan_id.clone()) },
            )
            .await
            .unwrap_err();
        assert_eq!(replay.code, codes::NOT_FOUND);

        // 6. Additional loan_id replay variants: unknown id, cross-provider id, expired id, and removed peer.
        let unknown_replay = broker
            .serve_borrow(
                &state,
                &peer_id,
                PeerLoginBorrowParams { provider: ProviderKind::Codex, account: "default".into(), loan_id: Some("does-not-exist".into()) },
            )
            .await
            .unwrap_err();
        assert_eq!(unknown_replay.code, codes::NOT_FOUND);

        let valid_for_cross_provider = broker.serve_borrow(&state, &peer_id, borrow_params.clone()).await.unwrap();
        state
            .settings
            .update(|s| {
                let mut next = s.clone();
                next.providers.entry(ProviderKind::ClaudeCode).or_default().allow_lending = true;
                Some((next, ()))
            })
            .unwrap();
        let cross_provider = broker
            .serve_borrow(
                &state,
                &peer_id,
                PeerLoginBorrowParams {
                    provider: ProviderKind::ClaudeCode,
                    account: "default".into(),
                    loan_id: Some(valid_for_cross_provider.loan_id.clone()),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(cross_provider.code, codes::FORBIDDEN);
        assert!(cross_provider.message.contains("loan does not belong"), "{}", cross_provider.message);
        state
            .settings
            .update(|s| {
                let mut next = s.clone();
                next.providers.entry(ProviderKind::ClaudeCode).or_default().allow_lending = false;
                Some((next, ()))
            })
            .unwrap();

        // Removed peer is rejected cleanly.
        membership.set(&format!("machine.{other_id}.paused"), json!(false)).unwrap();
        membership.remove(&other_id, RemoveReason::User).unwrap();
        let removed_err = broker.serve_borrow(&state, &other_id, borrow_params.clone()).await.unwrap_err();
        assert_eq!(removed_err.code, codes::NOT_FOUND);

        // 7. Expired loan_id replay on serve_borrow is rejected and released; prune_removed releases expired + opted-out loans.
        let expired_loan_id = Uuid::now_v7().to_string();
        let expired_row = LoanRow {
            loan_id: expired_loan_id.clone(),
            role: LoanRole::Lender,
            peer: peer_id.clone(),
            provider: ProviderKind::Codex,
            account: "default".into(),
            local_instance: None,
            generation: 1,
            expires_at: Some(Utc::now() - chrono::TimeDelta::minutes(5)),
            last_pushed_at: None,
            last_error: None,
            created_at: Utc::now() - chrono::TimeDelta::hours(9),
        };
        state.store.loan_open(&expired_row).unwrap();
        let expired_replay = broker
            .serve_borrow(
                &state,
                &peer_id,
                PeerLoginBorrowParams { provider: ProviderKind::Codex, account: "default".into(), loan_id: Some(expired_loan_id.clone()) },
            )
            .await
            .unwrap_err();
        assert_eq!(expired_replay.code, codes::NOT_FOUND);
        assert!(state.store.loan_get(&expired_loan_id).unwrap().is_none());

        // Turn allow_lending off -> prune_removed releases open lender loans immediately.
        state
            .settings
            .update(|s| {
                let mut next = s.clone();
                next.providers.entry(ProviderKind::Codex).or_default().allow_lending = false;
                Some((next, ()))
            })
            .unwrap();
        broker.prune_removed(&state).await;
        assert!(state.store.loans_open(LoanRole::Lender).unwrap().is_empty());

        // 8. Concurrent borrow renewal + revoke under borrow_gate leave no resurrected revoked loan.
        state
            .settings
            .update(|s| {
                let mut next = s.clone();
                next.providers.entry(ProviderKind::Codex).or_default().allow_lending = true;
                Some((next, ()))
            })
            .unwrap();
        let seeded_loan = broker.serve_borrow(&state, &peer_id, borrow_params.clone()).await.unwrap();
        let (renew_outcome, revoke_outcome) = tokio::join!(
            broker.serve_borrow(
                &state,
                &peer_id,
                PeerLoginBorrowParams {
                    provider: ProviderKind::Codex,
                    account: "default".into(),
                    loan_id: Some(seeded_loan.loan_id.clone()),
                },
            ),
            broker.revoke(&state, LoginBrokerRevokeParams { loan_id: Some(seeded_loan.loan_id.clone()), ..Default::default() }),
        );
        let revoked_res = revoke_outcome.unwrap();
        assert_eq!(revoked_res.released, 1);
        if let Err(err) = renew_outcome {
            assert_eq!(err.code, codes::NOT_FOUND);
        }
        assert!(state.store.loans_open(LoanRole::Lender).unwrap().is_empty());
        let replay_after_race = broker
            .serve_borrow(
                &state,
                &peer_id,
                PeerLoginBorrowParams { provider: ProviderKind::Codex, account: "default".into(), loan_id: Some(seeded_loan.loan_id) },
            )
            .await
            .unwrap_err();
        assert_eq!(replay_after_race.code, codes::NOT_FOUND);

        // 9. Monotonic generation across store reopening & borrower restart.
        let b1 = broker.serve_borrow(&state, &peer_id, borrow_params.clone()).await.unwrap();
        let restarted_row = LoanRow {
            loan_id: b1.loan_id.clone(),
            role: LoanRole::Lender,
            peer: peer_id.clone(),
            provider: ProviderKind::Codex,
            account: "default".into(),
            local_instance: None,
            generation: 1,
            expires_at: b1.expires_at,
            last_pushed_at: None,
            last_error: None,
            created_at: Utc::now(),
        };
        state.store.loan_open(&restarted_row).unwrap();
        assert_eq!(state.store.loan_get(&b1.loan_id).unwrap().unwrap().generation, 2);

        // 10. Omp requires opt-in and stops child cleanly on revoke/opt-out.
        let omp_err = broker
            .serve_borrow(&state, &peer_id, PeerLoginBorrowParams { provider: ProviderKind::Omp, account: "default".into(), loan_id: None })
            .await
            .unwrap_err();
        assert_eq!(omp_err.code, codes::FORBIDDEN);
        let peer_status = broker.serve_status(&state, &peer_id).await;
        assert!(!peer_status.lendable_kinds.contains(&ProviderKind::Omp));
        broker.stop_omp().await;

        // 11. Pushed secrets: MachineSecrets policy, known provider variable check, plaintext overwrite block, and cross-peer guard.
        let sealed_ok = crate::secret_store::seal(
            &membership.keys().sealing_public(),
            &crate::secret_store::seal_context("provider.cursor.CURSOR_API_KEY", &peer_id, &me),
            b"remote-cursor-key",
        )
        .unwrap();
        let params = PeerSecretsPutParams { name: "provider.cursor.CURSOR_API_KEY".into(), sealed: B64.encode(&sealed_ok) };
        assert_eq!(serve_secrets_put(&state, &peer_id, params.clone()).unwrap_err().code, codes::FORBIDDEN);

        membership.set(&format!("allow.{me}.secrets"), json!(true)).unwrap();
        let non_provider = PeerSecretsPutParams { name: "arbitrary.name".into(), sealed: B64.encode(&sealed_ok) };
        assert_eq!(serve_secrets_put(&state, &peer_id, non_provider).unwrap_err().code, codes::INVALID_PARAMS);

        // Un-externalized plaintext literal credential in settings blocks overwrite with CONFLICT.
        let mut raw_settings = state.settings.get();
        raw_settings.providers.entry(ProviderKind::Cursor).or_default().env.insert("CURSOR_API_KEY".into(), "plain-local-literal".into());
        state.settings.seed_raw_for_test(raw_settings.clone());
        let conflict_plain = serve_secrets_put(&state, &peer_id, params.clone()).unwrap_err();
        assert_eq!(conflict_plain.code, codes::CONFLICT);

        // Externalized local secret in SecretStore also blocks pushed overwrite (put_sealed refuses Local -> INVALID_PARAMS).
        raw_settings
            .providers
            .entry(ProviderKind::Cursor)
            .or_default()
            .env
            .insert("CURSOR_API_KEY".into(), crate::secret_store::reference("provider.cursor.CURSOR_API_KEY"));
        state.settings.seed_raw_for_test(raw_settings);
        let store = crate::secret_store::store_of(&state).unwrap();
        store.put("provider.cursor.CURSOR_API_KEY", "plain-local-literal", &crate::secret_store::SecretSource::Local).unwrap();
        let conflict_local = serve_secrets_put(&state, &peer_id, params).unwrap_err();
        assert_eq!(conflict_local.code, codes::INVALID_PARAMS);
        assert_eq!(store.get("provider.cursor.CURSOR_API_KEY").unwrap().unwrap().expose(), "plain-local-literal");

        // Cross-peer overwrite through serve_secrets_put.
        let third_id = Uuid::now_v7().to_string();
        membership
            .add(
                MachineDescriptor {
                    machine_id: third_id.clone(),
                    name: "third".into(),
                    os: "linux".into(),
                    signing_key: super::super::keys::MachineKeys::generate().signing_public_b64(),
                    sealing_key: super::super::keys::MachineKeys::generate().sealing_public_b64(),
                    ts_node_id: None,
                    ts_name: None,
                    port: None,
                },
                JoinVia::Auto,
            )
            .unwrap();
        let sealed_first = crate::secret_store::seal(
            &membership.keys().sealing_public(),
            &crate::secret_store::seal_context("provider.opencode.OPENAI_API_KEY", &peer_id, &me),
            b"peer-one-key",
        )
        .unwrap();
        serve_secrets_put(
            &state,
            &peer_id,
            PeerSecretsPutParams { name: "provider.opencode.OPENAI_API_KEY".into(), sealed: B64.encode(&sealed_first) },
        )
        .unwrap();
        let sealed_second = crate::secret_store::seal(
            &membership.keys().sealing_public(),
            &crate::secret_store::seal_context("provider.opencode.OPENAI_API_KEY", &third_id, &me),
            b"peer-two-key",
        )
        .unwrap();
        let cross_peer_put = serve_secrets_put(
            &state,
            &third_id,
            PeerSecretsPutParams { name: "provider.opencode.OPENAI_API_KEY".into(), sealed: B64.encode(&sealed_second) },
        )
        .unwrap_err();
        assert_eq!(cross_peer_put.code, codes::INVALID_PARAMS);
        assert_eq!(store.get("provider.opencode.OPENAI_API_KEY").unwrap().unwrap().expose(), "peer-one-key");

        let _ = std::fs::remove_dir_all(root);
    }

    struct StubBrokerHub {
        me: String,
        broker_id: String,
        borrower_sealing_pub: String,
        released: Mutex<Vec<(String, String)>>,
        shutdown: tokio_util::sync::CancellationToken,
    }

    #[async_trait]
    impl RemoteHub for StubBrokerHub {
        fn self_id(&self) -> String {
            self.me.clone()
        }
        fn self_name(&self) -> String {
            "borrower".into()
        }
        fn resolve(&self, _query: &str) -> Result<crate::orchestrator::remote_delegation::RemoteTarget, String> {
            Err("unused".into())
        }
        fn target(&self, id: &str) -> Option<crate::orchestrator::remote_delegation::RemoteTarget> {
            (id == self.broker_id).then(|| crate::orchestrator::remote_delegation::RemoteTarget {
                id: self.broker_id.clone(),
                name: "lender".into(),
                online: true,
                paused: false,
                features: None,
            })
        }
        fn targets(&self) -> Vec<crate::orchestrator::remote_delegation::RemoteTarget> {
            Vec::new()
        }
        async fn call(&self, target: &str, method: &str, params: Value) -> Result<Value, CallFailure> {
            match method {
                PeerLoginBorrow::NAME => {
                    let loan_id = Uuid::now_v7().to_string();
                    let login = BorrowedLogin::Claude {
                        access_token: "tok-no-email".into(),
                        expires_at_ms: Some((Utc::now() + chrono::TimeDelta::hours(2)).timestamp_millis()),
                    };
                    let sealed = seal_login(
                        &self.borrower_sealing_pub,
                        &login_context(&loan_id, &self.broker_id, &self.me, ProviderKind::ClaudeCode),
                        &login,
                    )
                    .unwrap();
                    Ok(json!({
                        "loan_id": loan_id,
                        "sealed": sealed,
                        "expires_at": (Utc::now() + chrono::TimeDelta::hours(2)),
                        // Missing email on purpose to test bound account unmatched refusal.
                    }))
                }
                PeerLoginRelease::NAME => {
                    let id = params.get("loan_id").and_then(Value::as_str).unwrap_or_default().to_string();
                    self.released.lock().unwrap().push((target.to_string(), id));
                    Ok(json!({}))
                }
                _ => Err(CallFailure::Remote(RpcError::method_not_found(method))),
            }
        }
        fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
            tokio::sync::broadcast::channel(4).1
        }
        fn kick(&self) {}
        async fn kicked(&self) {
            std::future::pending::<()>().await;
        }
        fn shutdown(&self) -> tokio_util::sync::CancellationToken {
            self.shutdown.clone()
        }
    }

    #[tokio::test]
    async fn k05_borrower_missing_email_apply_push_and_serve_release_guards() {
        let root = std::env::temp_dir().join(format!("koko-broker-k05-b-{}", Uuid::now_v7()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = crate::state::AppState::initialize(&paths).unwrap();
        let membership = state.network.membership().unwrap();
        let info = crate::network::membership::SelfInfo {
            name: "borrower".into(),
            os: std::env::consts::OS.into(),
            ts_node_id: None,
            ts_name: None,
            port: None,
        };
        membership.genesis("owner", "tailnet", &info).unwrap();
        let me = membership.machine_id();
        let lender_keys = super::super::keys::MachineKeys::generate();
        let lender_id = Uuid::now_v7().to_string();
        membership
            .add(
                MachineDescriptor {
                    machine_id: lender_id.clone(),
                    name: "lender".into(),
                    os: "linux".into(),
                    signing_key: lender_keys.signing_public_b64(),
                    sealing_key: lender_keys.sealing_public_b64(),
                    ts_node_id: None,
                    ts_name: None,
                    port: None,
                },
                JoinVia::Auto,
            )
            .unwrap();
        membership.set("broker", json!(lender_id)).unwrap();
        let created = crate::provider_accounts::create(
            &state,
            AccountsCreateParams { kind: ProviderKind::ClaudeCode, name: "Work".into(), directory: None },
        )
        .unwrap();
        state
            .settings
            .update(|s| {
                let mut next = s.clone();
                next.providers.get_mut(&ProviderKind::ClaudeCode).unwrap().accounts.get_mut(&created.instance).unwrap().email =
                    Some("work@example.com".into());
                Some((next, ()))
            })
            .unwrap();
        state.network.set_enabled(true);

        let hub = Arc::new(StubBrokerHub {
            me: me.clone(),
            broker_id: lender_id.clone(),
            borrower_sealing_pub: membership.keys().sealing_public_b64(),
            released: Mutex::new(Vec::new()),
            shutdown: tokio_util::sync::CancellationToken::new(),
        });
        let stub_broker = LoginBroker::new(hub.clone(), state.network.clone(), state.store.clone(), state.settings.clone());
        stub_broker.set_binding(ProviderKind::ClaudeCode, &created.instance, Some("default")).unwrap();
        let lease = stub_broker.lease_for(ProviderKind::ClaudeCode, &created.instance, "default");

        // 1. Bound account with expected email refuses lender answer missing email, releasing the loan on lender.
        let err = stub_broker.borrow_as(&lease, false, false).await.unwrap_err();
        assert!(matches!(err, BrokerError::Unmatched { email: Some(ref e), .. } if e == "work@example.com"), "{err:?}");
        assert_eq!(hub.released.lock().unwrap().len(), 1);

        // Unbinding prevents borrow_from_broker from committing a loan row even with matching email/adopt=true.
        stub_broker.set_binding(ProviderKind::ClaudeCode, &created.instance, None).unwrap();
        let unbound_err = stub_broker.borrow_as(&lease, true, true).await.unwrap_err();
        assert!(matches!(unbound_err, BrokerError::NotLender(_)), "{unbound_err:?}");
        assert!(state.store.loans_open(LoanRole::Borrower).unwrap().is_empty());
        assert_eq!(hub.released.lock().unwrap().len(), 2);

        // 2. apply_push validation & serve_release borrower-side cleanup under lease.gate.
        let active_loan_id = Uuid::now_v7().to_string();
        state
            .store
            .loan_open(&LoanRow {
                loan_id: active_loan_id.clone(),
                role: LoanRole::Borrower,
                peer: lender_id.clone(),
                provider: ProviderKind::ClaudeCode,
                account: "default".into(),
                local_instance: Some(created.instance.clone()),
                generation: 3,
                expires_at: Some(Utc::now() + chrono::TimeDelta::hours(2)),
                last_pushed_at: None,
                last_error: None,
                created_at: Utc::now(),
            })
            .unwrap();
        {
            let mut st = lock(&lease.state);
            st.loan_id = Some(active_loan_id.clone());
            st.broker = lender_id.clone();
            st.generation = 3;
        }
        let expired_login = BorrowedLogin::Claude { access_token: "old".into(), expires_at_ms: Some(1000) };
        let bad_sealed = seal_login(
            &membership.keys().sealing_public_b64(),
            &login_context(&active_loan_id, &lender_id, &me, ProviderKind::ClaudeCode),
            &expired_login,
        )
        .unwrap();
        let wrong_peer_push = stub_broker
            .apply_push(
                "wrong-peer",
                PeerLoginPushParams {
                    loan_id: active_loan_id.clone(),
                    provider: ProviderKind::ClaudeCode,
                    sealed: bad_sealed.clone(),
                    expires_at: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(wrong_peer_push.code, codes::NOT_FOUND);
        let expired_push = stub_broker
            .apply_push(
                &lender_id,
                PeerLoginPushParams {
                    loan_id: active_loan_id.clone(),
                    provider: ProviderKind::ClaudeCode,
                    sealed: bad_sealed,
                    expires_at: Some(Utc::now() - chrono::TimeDelta::minutes(1)),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(expired_push.code, codes::INVALID_PARAMS);

        // Valid push increments generation from stored generation (3 -> 4).
        let fresh_exp = Utc::now() + chrono::TimeDelta::hours(4);
        let good_login = BorrowedLogin::Claude { access_token: "new-tok".into(), expires_at_ms: Some(fresh_exp.timestamp_millis()) };
        let good_sealed = seal_login(
            &membership.keys().sealing_public_b64(),
            &login_context(&active_loan_id, &lender_id, &me, ProviderKind::ClaudeCode),
            &good_login,
        )
        .unwrap();
        stub_broker
            .apply_push(
                &lender_id,
                PeerLoginPushParams {
                    loan_id: active_loan_id.clone(),
                    provider: ProviderKind::ClaudeCode,
                    sealed: good_sealed,
                    expires_at: Some(fresh_exp),
                },
            )
            .await
            .unwrap();
        assert_eq!(lock(&lease.state).generation, 4);

        // Wrong peer on serve_release cannot drop someone else's loan.
        stub_broker.serve_release(&state, "wrong-peer", PeerLoginReleaseParams { loan_id: active_loan_id.clone() }).await.unwrap();
        assert!(state.store.loan_get(&active_loan_id).unwrap().is_some());

        // Real lender calling serve_release revokes the borrower loan and clears lease state immediately.
        stub_broker.serve_release(&state, &lender_id, PeerLoginReleaseParams { loan_id: active_loan_id.clone() }).await.unwrap();
        assert!(state.store.loan_get(&active_loan_id).unwrap().is_none());
        assert!(lock(&lease.state).loan_id.is_none());

        // 3. leave_unmatched clears matching lease state under lease.gate before async peer release and won't clobber a newer loan.
        let unmatched_loan_id = Uuid::now_v7().to_string();
        let unmatched_row = LoanRow {
            loan_id: unmatched_loan_id.clone(),
            role: LoanRole::Borrower,
            peer: lender_id.clone(),
            provider: ProviderKind::ClaudeCode,
            account: "default".into(),
            local_instance: Some(created.instance.clone()),
            generation: 1,
            expires_at: Some(Utc::now() + chrono::TimeDelta::hours(2)),
            last_pushed_at: None,
            last_error: None,
            created_at: Utc::now(),
        };
        state.store.loan_open(&unmatched_row).unwrap();
        stub_broker.set_binding(ProviderKind::ClaudeCode, &created.instance, Some("default")).unwrap();
        let unmatched_lease = stub_broker.lease_for(ProviderKind::ClaudeCode, &created.instance, "default");
        {
            let mut st = lock(&unmatched_lease.state);
            st.loan_id = Some(unmatched_loan_id.clone());
            st.broker = lender_id.clone();
            st.generation = 1;
        }
        stub_broker.leave_unmatched(&state, &unmatched_row, &created.instance, "other-lender", Some("u@example.com")).await;
        assert!(state.store.loan_get(&unmatched_loan_id).unwrap().is_none());
        assert!(lock(&unmatched_lease.state).loan_id.is_none());
        assert!(stub_broker.binding(ProviderKind::ClaudeCode, &created.instance).is_none());
        assert_eq!(
            stub_broker.unmatched(ProviderKind::ClaudeCode, &created.instance),
            Some(("other-lender".into(), Some("u@example.com".into())))
        );

        // Stale loan must not overwrite a concurrent rebind with a newer active loan_id.
        let stale_loan_id = Uuid::now_v7().to_string();
        let newer_loan_id = Uuid::now_v7().to_string();
        state.store.loan_open(&LoanRow { loan_id: stale_loan_id.clone(), ..unmatched_row.clone() }).unwrap();
        state.store.loan_open(&LoanRow { loan_id: newer_loan_id.clone(), account: "work".into(), ..unmatched_row.clone() }).unwrap();
        stub_broker.set_binding(ProviderKind::ClaudeCode, &created.instance, Some("work")).unwrap();
        stub_broker.set_unmatched(ProviderKind::ClaudeCode, &created.instance, None);
        let newer_lease = stub_broker.lease_for(ProviderKind::ClaudeCode, &created.instance, "work");
        {
            let mut st = lock(&newer_lease.state);
            st.loan_id = Some(newer_loan_id.clone());
            st.broker = "other-lender".into();
            st.generation = 1;
        }
        let stale_row = state.store.loan_get(&stale_loan_id).unwrap().unwrap();
        stub_broker.leave_unmatched(&state, &stale_row, &created.instance, "other-lender", Some("u@example.com")).await;
        assert!(state.store.loan_get(&stale_loan_id).unwrap().is_none());
        assert!(state.store.loan_get(&newer_loan_id).unwrap().is_some());
        assert_eq!(stub_broker.binding(ProviderKind::ClaudeCode, &created.instance).as_deref(), Some("work"));
        assert!(stub_broker.unmatched(ProviderKind::ClaudeCode, &created.instance).is_none());
        assert_eq!(lock(&newer_lease.state).loan_id.as_deref(), Some(newer_loan_id.as_str()));

        // (a) Detached stale_lease waiting on stale_lease.gate must not clobber a concurrent rebind to "work".
        let detached_stale_loan = Uuid::now_v7().to_string();
        let detached_newer_loan = Uuid::now_v7().to_string();
        let detached_stale_row = LoanRow { loan_id: detached_stale_loan.clone(), ..unmatched_row.clone() };
        state.store.loan_open(&detached_stale_row).unwrap();
        stub_broker.set_binding(ProviderKind::ClaudeCode, &created.instance, Some("default")).unwrap();
        stub_broker.set_unmatched(ProviderKind::ClaudeCode, &created.instance, None);
        let stale_lease = stub_broker.lease_for(ProviderKind::ClaudeCode, &created.instance, "default");
        {
            let mut st = lock(&stale_lease.state);
            st.loan_id = Some(detached_stale_loan.clone());
            st.broker = lender_id.clone();
            st.generation = 1;
        }
        let stale_gate = stale_lease.gate.lock().await;
        let detached_task =
            stub_broker.leave_unmatched(&state, &detached_stale_row, &created.instance, "other-lender", Some("u@example.com"));
        let rebind_task = async {
            tokio::task::yield_now().await;
            tokio::task::yield_now().await;
            stub_broker.set_binding(ProviderKind::ClaudeCode, &created.instance, Some("work")).unwrap();
            let swapped_lease = stub_broker.lease_for(ProviderKind::ClaudeCode, &created.instance, "work");
            state
                .store
                .loan_open(&LoanRow { loan_id: detached_newer_loan.clone(), account: "work".into(), ..unmatched_row.clone() })
                .unwrap();
            let mut st = lock(&swapped_lease.state);
            st.loan_id = Some(detached_newer_loan.clone());
            st.broker = "other-lender".into();
            st.generation = 1;
            drop(st);
            drop(stale_gate);
            swapped_lease
        };
        let (_, swapped_lease) = tokio::join!(detached_task, rebind_task);
        assert!(state.store.loan_get(&detached_stale_loan).unwrap().is_none());
        assert!(lock(&stale_lease.state).loan_id.is_none());
        assert!(state.store.loan_get(&detached_newer_loan).unwrap().is_some());
        assert_eq!(stub_broker.binding(ProviderKind::ClaudeCode, &created.instance).as_deref(), Some("work"));
        assert!(stub_broker.unmatched(ProviderKind::ClaudeCode, &created.instance).is_none());
        assert_eq!(lock(&swapped_lease.state).loan_id.as_deref(), Some(detached_newer_loan.as_str()));

        // (b) Empty self.leases (None branch) with a newer open borrower loan on the same account must not clear binding or mark unmatched.
        lock(&stub_broker.leases).clear();
        stub_broker.set_binding(ProviderKind::ClaudeCode, &created.instance, Some("default")).unwrap();
        stub_broker.set_unmatched(ProviderKind::ClaudeCode, &created.instance, None);
        let stale_loan_id_2 = Uuid::now_v7().to_string();
        let newer_loan_id_2 = Uuid::now_v7().to_string();
        let stale_row_2 = LoanRow { loan_id: stale_loan_id_2.clone(), ..unmatched_row.clone() };
        state.store.loan_open(&stale_row_2).unwrap();
        state.store.loan_open(&LoanRow { loan_id: newer_loan_id_2.clone(), ..unmatched_row }).unwrap();
        stub_broker.leave_unmatched(&state, &stale_row_2, &created.instance, "other-lender", Some("u@example.com")).await;
        assert!(state.store.loan_get(&stale_loan_id_2).unwrap().is_none());
        assert!(state.store.loan_get(&newer_loan_id_2).unwrap().is_some());
        assert_eq!(stub_broker.binding(ProviderKind::ClaudeCode, &created.instance).as_deref(), Some("default"));
        assert!(stub_broker.unmatched(ProviderKind::ClaudeCode, &created.instance).is_none());

        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn serve_borrow_on_rotated_token_excludes_requester_and_pushes_other_borrowers_async() {
        use base64::Engine as _;

        struct PushGateHub {
            me: String,
            peers: Vec<String>,
            pushes: Mutex<Vec<String>>,
            arrived: tokio::sync::mpsc::UnboundedSender<String>,
            done: tokio::sync::mpsc::UnboundedSender<String>,
            release: tokio::sync::watch::Receiver<bool>,
            shutdown: tokio_util::sync::CancellationToken,
        }

        #[async_trait]
        impl RemoteHub for PushGateHub {
            fn self_id(&self) -> String {
                self.me.clone()
            }
            fn self_name(&self) -> String {
                "lender".into()
            }
            fn resolve(&self, _query: &str) -> Result<crate::orchestrator::remote_delegation::RemoteTarget, String> {
                Err("unused".into())
            }
            fn target(&self, id: &str) -> Option<crate::orchestrator::remote_delegation::RemoteTarget> {
                self.peers.iter().any(|peer| peer == id).then(|| crate::orchestrator::remote_delegation::RemoteTarget {
                    id: id.to_string(),
                    name: id.to_string(),
                    online: true,
                    paused: false,
                    features: None,
                })
            }
            fn targets(&self) -> Vec<crate::orchestrator::remote_delegation::RemoteTarget> {
                Vec::new()
            }
            async fn call(&self, target: &str, method: &str, _params: Value) -> Result<Value, CallFailure> {
                if method == PeerLoginPush::NAME {
                    let _ = self.arrived.send(target.to_string());
                    let mut release = self.release.clone();
                    let _ = release.wait_for(|open| *open).await;
                    self.pushes.lock().unwrap().push(target.to_string());
                    let _ = self.done.send(target.to_string());
                    return Ok(json!({}));
                }
                Err(CallFailure::Remote(RpcError::method_not_found(method)))
            }
            fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
                tokio::sync::broadcast::channel(4).1
            }
            fn kick(&self) {}
            async fn kicked(&self) {
                std::future::pending::<()>().await;
            }
            fn shutdown(&self) -> tokio_util::sync::CancellationToken {
                self.shutdown.clone()
            }
        }

        let root = std::env::temp_dir().join(format!("koko-broker-rot-{}", Uuid::now_v7()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = crate::state::AppState::initialize(&paths).unwrap();
        let membership = state.network.membership().unwrap();
        let info = crate::network::membership::SelfInfo {
            name: "lender".into(),
            os: std::env::consts::OS.into(),
            ts_node_id: None,
            ts_name: None,
            port: None,
        };
        membership.genesis("owner", "tailnet", &info).unwrap();
        let me = membership.machine_id();
        let requester_id = Uuid::now_v7().to_string();
        let other_id = Uuid::now_v7().to_string();
        for (id, name) in [(&requester_id, "requester"), (&other_id, "other")] {
            let keys = super::super::keys::MachineKeys::generate();
            membership
                .add(
                    MachineDescriptor {
                        machine_id: id.clone(),
                        name: name.into(),
                        os: "linux".into(),
                        signing_key: keys.signing_public_b64(),
                        sealing_key: keys.sealing_public_b64(),
                        ts_node_id: None,
                        ts_name: None,
                        port: None,
                    },
                    JoinVia::Auto,
                )
                .unwrap();
        }
        membership.set(&format!("allow.{me}.logins"), json!(true)).unwrap();
        membership.set("broker", json!(me)).unwrap();
        state.network.set_enabled(true);

        let codex_home = root.join("codex-home");
        std::fs::create_dir_all(&codex_home).unwrap();
        let write_codex = |marker: &str| {
            let exp = (Utc::now() + chrono::TimeDelta::days(10)).timestamp();
            let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
            let payload =
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!(r#"{{"exp":{exp},"jti":"{marker}"}}"#).as_bytes());
            let id_payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"email":"user@example.com"}"#);
            std::fs::write(
                codex_home.join("auth.json"),
                json!({
                    "tokens": {
                        "access_token": format!("{header}.{payload}.sig"),
                        "account_id": "acct-1",
                        "id_token": format!("{header}.{id_payload}.sig"),
                    }
                })
                .to_string(),
            )
            .unwrap();
        };
        write_codex("tok-v1");
        crate::accounts_shared::remember_terminal_email(&state.store, ProviderKind::Codex, Some("user@example.com"));
        state
            .settings
            .update(|s| {
                let mut next = s.clone();
                let provider = next.providers.entry(ProviderKind::Codex).or_default();
                provider.allow_lending = true;
                provider.env.insert("CODEX_HOME".into(), codex_home.to_string_lossy().into_owned());
                Some((next, ()))
            })
            .unwrap();

        let (arrived_tx, mut arrived_rx) = tokio::sync::mpsc::unbounded_channel();
        let (done_tx, mut done_rx) = tokio::sync::mpsc::unbounded_channel();
        let (release_tx, release_rx) = tokio::sync::watch::channel(false);
        let hub = Arc::new(PushGateHub {
            me: me.clone(),
            peers: vec![requester_id.clone(), other_id.clone()],
            pushes: Mutex::new(Vec::new()),
            arrived: arrived_tx,
            done: done_tx,
            release: release_rx,
            shutdown: tokio_util::sync::CancellationToken::new(),
        });
        let broker = LoginBroker::new(hub.clone(), state.network.clone(), state.store.clone(), state.settings.clone());

        let borrow_params = PeerLoginBorrowParams { provider: ProviderKind::Codex, account: "default".into(), loan_id: None };
        broker.serve_borrow(&state, &requester_id, borrow_params.clone()).await.unwrap();
        broker.serve_borrow(&state, &other_id, borrow_params.clone()).await.unwrap();
        assert!(hub.pushes.lock().unwrap().is_empty());

        // Rotating token triggers an async push only to other_peer, without blocking serve_borrow on the requester.
        write_codex("tok-v2");
        tokio::time::timeout(Duration::from_secs(2), broker.serve_borrow(&state, &requester_id, borrow_params))
            .await
            .expect("serve_borrow must return immediately without awaiting peer push")
            .unwrap();

        let arrived = tokio::time::timeout(Duration::from_secs(2), arrived_rx.recv()).await.expect("other peer push started").unwrap();
        assert_eq!(arrived, other_id);
        assert!(hub.pushes.lock().unwrap().is_empty(), "push has not completed before release gate");

        release_tx.send(true).unwrap();
        let pushed = tokio::time::timeout(Duration::from_secs(2), done_rx.recv()).await.expect("other peer push finished").unwrap();
        assert_eq!(pushed, other_id);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), arrived_rx.recv()).await.is_err(),
            "requester must be excluded from rotation push"
        );
        assert_eq!(*hub.pushes.lock().unwrap(), vec![other_id]);

        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn rebind_borrowers_rebinds_bound_account_after_prior_loan_was_pruned() {
        struct RebindStubHub {
            me: String,
            vps_id: String,
            borrower_sealing_pub: String,
            borrow_calls: std::sync::atomic::AtomicUsize,
            shutdown: tokio_util::sync::CancellationToken,
        }

        #[async_trait]
        impl RemoteHub for RebindStubHub {
            fn self_id(&self) -> String {
                self.me.clone()
            }
            fn self_name(&self) -> String {
                "pc".into()
            }
            fn resolve(&self, _query: &str) -> Result<crate::orchestrator::remote_delegation::RemoteTarget, String> {
                Err("unused".into())
            }
            fn target(&self, id: &str) -> Option<crate::orchestrator::remote_delegation::RemoteTarget> {
                (id == self.vps_id).then(|| crate::orchestrator::remote_delegation::RemoteTarget {
                    id: self.vps_id.clone(),
                    name: "vps".into(),
                    online: true,
                    paused: false,
                    features: None,
                })
            }
            fn targets(&self) -> Vec<crate::orchestrator::remote_delegation::RemoteTarget> {
                Vec::new()
            }
            async fn call(&self, _target: &str, method: &str, params: Value) -> Result<Value, CallFailure> {
                match method {
                    PeerLoginStatusMethod::NAME => Ok(serde_json::to_value(PeerLoginStatus {
                        broker: Some(self.vps_id.clone()),
                        is_broker: true,
                        lendable: vec![LendableAccount {
                            provider: ProviderKind::Codex,
                            account: "vps-codex".into(),
                            name: "Shared Codex".into(),
                            email: Some("codex@example.com".into()),
                            plan: None,
                        }],
                        ..Default::default()
                    })
                    .unwrap()),
                    PeerLoginBorrow::NAME => {
                        self.borrow_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        assert_eq!(params["account"], "vps-codex");
                        let loan_id = Uuid::now_v7().to_string();
                        let login = BorrowedLogin::Codex {
                            access_token: "vps-tok".into(),
                            account_id: "acct-vps".into(),
                            plan_type: None,
                            id_token: None,
                        };
                        let sealed = seal_login(
                            &self.borrower_sealing_pub,
                            &login_context(&loan_id, &self.vps_id, &self.me, ProviderKind::Codex),
                            &login,
                        )
                        .unwrap();
                        Ok(json!({
                            "loan_id": loan_id,
                            "sealed": sealed,
                            "expires_at": Utc::now() + chrono::TimeDelta::hours(2),
                            "email": "codex@example.com",
                        }))
                    }
                    _ => Err(CallFailure::Remote(RpcError::method_not_found(method))),
                }
            }
            fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
                tokio::sync::broadcast::channel(4).1
            }
            fn kick(&self) {}
            async fn kicked(&self) {
                std::future::pending::<()>().await;
            }
            fn shutdown(&self) -> tokio_util::sync::CancellationToken {
                self.shutdown.clone()
            }
        }

        let root = std::env::temp_dir().join(format!("koko-broker-rebind-{}", Uuid::now_v7()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = crate::state::AppState::initialize(&paths).unwrap();
        let membership = state.network.membership().unwrap();
        let info = crate::network::membership::SelfInfo {
            name: "pc".into(),
            os: std::env::consts::OS.into(),
            ts_node_id: None,
            ts_name: None,
            port: None,
        };
        membership.genesis("owner", "tailnet", &info).unwrap();
        let me = membership.machine_id();
        let vps_keys = super::super::keys::MachineKeys::generate();
        let vps_id = Uuid::now_v7().to_string();
        membership
            .add(
                MachineDescriptor {
                    machine_id: vps_id.clone(),
                    name: "vps".into(),
                    os: "linux".into(),
                    signing_key: vps_keys.signing_public_b64(),
                    sealing_key: vps_keys.sealing_public_b64(),
                    ts_node_id: None,
                    ts_name: None,
                    port: None,
                },
                JoinVia::Auto,
            )
            .unwrap();
        membership.set("broker", json!(vps_id)).unwrap();
        state.network.set_enabled(true);

        let created = crate::provider_accounts::create(
            &state,
            AccountsCreateParams { kind: ProviderKind::Codex, name: "PC Codex".into(), directory: None },
        )
        .unwrap();
        state
            .settings
            .update(|s| {
                let mut next = s.clone();
                next.providers.get_mut(&ProviderKind::Codex).unwrap().accounts.get_mut(&created.instance).unwrap().email =
                    Some("codex@example.com".into());
                Some((next, ()))
            })
            .unwrap();

        let hub = Arc::new(RebindStubHub {
            me: me.clone(),
            vps_id: vps_id.clone(),
            borrower_sealing_pub: membership.keys().sealing_public_b64(),
            borrow_calls: std::sync::atomic::AtomicUsize::new(0),
            shutdown: tokio_util::sync::CancellationToken::new(),
        });
        let broker = LoginBroker::new(hub.clone(), state.network.clone(), state.store.clone(), state.settings.clone());

        // Prior binding exists (e.g. from previous lender `mac-codex`), while open borrower loan was pruned.
        broker.set_binding(ProviderKind::Codex, &created.instance, Some("mac-codex")).unwrap();
        assert!(state.store.loans_open(LoanRole::Borrower).unwrap().is_empty());

        broker.rebind_borrowers(&state).await;

        assert_eq!(broker.binding(ProviderKind::Codex, &created.instance).as_deref(), Some("vps-codex"));
        let loans = state.store.loans_open(LoanRole::Borrower).unwrap();
        assert_eq!(loans.len(), 1);
        assert_eq!((loans[0].peer.as_str(), loans[0].account.as_str()), (vps_id.as_str(), "vps-codex"));
        assert_eq!(hub.borrow_calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Once bound to the current lender (`vps-codex`), an explicit same-lender loan release is not auto-reborrowed.
        state.store.loan_release(&loans[0].loan_id).unwrap();
        lock(&broker.leases).clear();
        broker.rebind_borrowers(&state).await;
        assert!(state.store.loans_open(LoanRole::Borrower).unwrap().is_empty());
        assert_eq!(hub.borrow_calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        let _ = std::fs::remove_dir_all(root);
    }
}
