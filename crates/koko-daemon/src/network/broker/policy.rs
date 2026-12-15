//! Broker policy: why a borrow did not work, and which lender a kind borrows from.
//!
//! Extracted from `broker.rs` without behavior changes: the refusal subjects
//! (`not_lender`, `unknown_machine`, `logins_off`), the `broker.choice`
//! register name, and every user-facing sentence are byte-identical, and the
//! parent module re-exports these items so callers keep their paths.

use super::*;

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
    pub(super) fn refuses_binding(&self) -> bool {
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
pub(super) const NOT_LENDER: &str = "not_lender";
pub(super) const UNKNOWN_MACHINE: &str = "unknown_machine";
/// The subject of the refusal a lender sends when `machine:logins` is off for the caller (`peers.rs`).
pub const LOGINS_OFF: &str = "logins_off";

/// The borrower's reading of a lender's refusal. A 0.27.2+ lender names it with a problem subject; an older one
/// only with its code and text.
pub(super) fn refusal_of(error: &RpcError, lender: &str, parties: impl Fn() -> Parties, paused_here: bool) -> BrokerError {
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
pub(super) fn chosen_in(projection: &crate::network::ops::Projection, lender: &str) -> Option<LenderVia> {
    choice_in(projection, CHOICE_REGISTER, lender)
}

fn choice_in(projection: &crate::network::ops::Projection, register: &str, lender: &str) -> Option<LenderVia> {
    let value = &projection.register(register)?.value;
    if value.get("machine_id").and_then(Value::as_str) != Some(lender) {
        return None;
    }
    serde_json::from_value(value.get("via")?.clone()).ok()
}

/// The default lender: the member the `broker` register names.
pub(super) fn default_lender(projection: &crate::network::ops::Projection) -> Option<String> {
    projection.broker().filter(|id| projection.is_member(id)).map(str::to_string)
}

/// The agent's own lender (`broker.kind:<kind>`, 0.27.3+), when it is set and names a current member. One that names
/// a removed machine is ignored: the agent follows the default again.
pub(super) fn own_lender(projection: &crate::network::ops::Projection, kind: ProviderKind) -> Option<String> {
    if !broker_supports(kind) {
        return None;
    }
    let id = projection.register(&lender_register(kind))?.value.as_str()?;
    (!id.is_empty() && projection.is_member(id)).then(|| id.to_string())
}

/// The machine `kind` borrows its sign-in from: its own lender when one is set, else the default.
pub fn effective_lender(projection: &crate::network::ops::Projection, kind: ProviderKind) -> Option<String> {
    own_lender(projection, kind).or_else(|| default_lender(projection))
}

/// How `kind`'s effective lender was chosen: from its own choice register when it has its own lender, else the default's.
pub(super) fn chosen_for(projection: &crate::network::ops::Projection, kind: Option<ProviderKind>, lender: &str) -> Option<LenderVia> {
    match kind.and_then(|kind| own_lender(projection, kind).map(|_| kind)) {
        Some(kind) => choice_in(projection, &lender_choice_register(kind), lender),
        None => chosen_in(projection, lender),
    }
}
