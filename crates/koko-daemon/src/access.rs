//! Pairing codes and token management. A code is six digits, lives ten
//! minutes, and is exchanged once at `POST /pair` for a client-scoped token.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use chrono::{DateTime, Duration, Utc};
use koko_protocol::methods::{
    PairedDevice, PairingCreateParams, PairingRequest, PairingState, PairingStatusResult, StepUpConfirmParams, StepUpConfirmResult,
    StepUpRequestResult,
};
use koko_protocol::{ClientRole, RpcError, Scope};
use koko_store::Store;
use rand::RngExt;
use uuid::Uuid;

/// What a code is for. A device code pairs a client; a machine code lets a member add the machine
/// that shows it to the network (design §2.4c). The two never redeem each other.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Purpose {
    Device,
    Machine,
}

/// What a redeemed code grants. Fixed when the invitation is made; the device cannot change it.
struct Grant {
    role: ClientRole,
    scopes: Vec<Scope>,
    token_expires_in_secs: Option<u64>,
    allowed_machines: Option<Vec<String>>,
    allowed_projects: Option<Vec<String>>,
}

struct Pending {
    /// Opaque handle for `access.pairing.status`; never accepted in place of the code.
    id: Uuid,
    label: String,
    expires_at: DateTime<Utc>,
    purpose: Purpose,
    /// Using the code only asks; the host must approve before a token exists.
    require_approval: bool,
    grant: Grant,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Decision {
    Waiting,
    Approved,
    Rejected,
}

/// A device that spent a code needing approval. It is found by the hash of its secret claim,
/// which only that device holds; the host addresses it by the invitation's id.
struct Claim {
    id: Uuid,
    request: PairingRequest,
    expires_at: DateTime<Utc>,
    decision: Decision,
    grant: Grant,
}

#[derive(Clone)]
enum Outcome {
    Joined(PairedDevice),
    Rejected(PairingRequest),
    Cancelled,
}

struct Remembered {
    outcome: Outcome,
    at: DateTime<Utc>,
}

/// Default paired client scopes: least-privilege `Agent` role. Agent operations
/// may still invoke tools inside authorized threads; this is not an OS sandbox.
#[allow(dead_code)]
pub fn paired_scopes() -> Vec<Scope> {
    ClientRole::Agent.scopes().to_vec()
}

/// Result of redeeming a pairing code.
#[derive(Debug, Clone)]
pub struct RedeemedPairing {
    pub token: String,
    pub scopes: Vec<Scope>,
    pub role: ClientRole,
    pub expires_at: Option<DateTime<Utc>>,
    pub allowed_machines: Option<Vec<String>>,
    pub allowed_projects: Option<Vec<String>>,
}

/// What using a code got the device.
#[derive(Debug)]
pub enum PairOutcome {
    Paired(RedeemedPairing),
    /// The code needs approval. `claim` is the secret the device collects its token with.
    AwaitingApproval {
        claim: String,
        expires_at: DateTime<Utc>,
    },
}

/// What a device polling `POST /pair/claim` gets.
#[derive(Debug)]
pub enum ClaimAnswer {
    Waiting { expires_at: DateTime<Utc> },
    Paired(RedeemedPairing),
}

const MAX_PAIRING_CODES: usize = 128;
const MAX_PAIRING_LABEL_BYTES: usize = 256;
const MAX_PAIRING_ATTEMPTS_PER_SOURCE: usize = 5;
const MAX_PAIRING_ATTEMPTS_GLOBAL: usize = 20;
const MAX_TRACKED_PAIRING_SOURCES: usize = 4096;
/// How many redeemed invitations `access.pairing.status` can still report, and for how long.
/// Only the device's token id, label and role are kept, never the code or the token.
const MAX_REMEMBERED_JOINS: usize = 128;
const JOIN_MEMORY_MINUTES: i64 = 10;
/// Devices waiting for approval at once, and how long one waits before its request lapses.
const MAX_WAITING_CLAIMS: usize = 128;
const CLAIM_MINUTES: i64 = 10;

fn normalize_allow_list(list: Option<Vec<String>>, kind: &str) -> Result<Option<Vec<String>>> {
    let Some(items) = list else {
        return Ok(None);
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            return Err(anyhow!("{kind} entries cannot be empty"));
        }
        let owned = trimmed.to_string();
        if !out.contains(&owned) {
            out.push(owned);
        }
    }
    Ok(Some(out))
}

#[derive(Default)]
struct PairingAttempts {
    by_source: HashMap<Option<IpAddr>, VecDeque<DateTime<Utc>>>,
    global: VecDeque<DateTime<Utc>>,
}

#[derive(Default)]
pub struct Pairing {
    codes: Mutex<HashMap<String, Pending>>,
    attempts: Mutex<PairingAttempts>,
    /// Keyed by the hash of the device's claim, never the claim itself.
    claims: Mutex<HashMap<String, Claim>>,
    outcomes: Mutex<HashMap<Uuid, Remembered>>,
}

#[derive(Debug, thiserror::Error)]
#[error("Too many pairing attempts. Wait a minute and try again")]
pub struct PairingRateLimited;

#[derive(Debug, thiserror::Error)]
#[error("That device name is reserved. Choose another name and pair again")]
pub struct ReservedDeviceName;

#[derive(Debug, thiserror::Error)]
#[error("The host rejected this device. Ask for a new invitation if that was a mistake")]
pub struct PairingRejected;

impl Pairing {
    #[cfg(test)]
    pub fn create(&self, label: Option<String>) -> Result<(String, DateTime<Utc>)> {
        self.create_with(PairingCreateParams { label, ..Default::default() })
    }

    #[cfg(test)]
    pub fn create_with(&self, params: PairingCreateParams) -> Result<(String, DateTime<Utc>)> {
        self.create_for(Purpose::Device, params).map(|(code, expires_at, _)| (code, expires_at))
    }

    /// Like `create_with`, and also returns the id `status` answers for.
    pub fn create_tracked(&self, params: PairingCreateParams) -> Result<(String, DateTime<Utc>, Uuid)> {
        self.create_for(Purpose::Device, params)
    }

    /// A code this machine shows so a member can add it to a network (`network.code.create`).
    pub fn create_machine_code(&self) -> Result<(String, DateTime<Utc>)> {
        self.create_for(Purpose::Machine, PairingCreateParams { label: Some("machine join".into()), ..Default::default() })
            .map(|(code, expires_at, _)| (code, expires_at))
    }

    fn create_for(&self, purpose: Purpose, params: PairingCreateParams) -> Result<(String, DateTime<Utc>, Uuid)> {
        if params.label.as_ref().is_some_and(|label| label.len() > MAX_PAIRING_LABEL_BYTES) {
            return Err(anyhow!("Device label is too long"));
        }
        if params.label.as_deref().is_some_and(crate::auth::is_reserved_label) {
            return Err(ReservedDeviceName.into());
        }
        if params.expires_in_secs == Some(0) {
            return Err(anyhow!("expires_in_secs must be positive"));
        }
        let allowed_machines = normalize_allow_list(params.allowed_machines, "allowed_machines")?;
        let allowed_projects = normalize_allow_list(params.allowed_projects, "allowed_projects")?;
        let role = params.role.unwrap_or(ClientRole::Agent);
        if purpose == Purpose::Device && matches!(role, ClientRole::Operator | ClientRole::Admin) && !params.allow_elevated {
            return Err(anyhow!("elevated pairing roles require explicit allow_elevated consent"));
        }
        let scopes = role.scopes().to_vec();
        let mut codes = self.codes.lock().unwrap();
        codes.retain(|_, p| p.expires_at > Utc::now());
        if codes.len() >= MAX_PAIRING_CODES {
            return Err(anyhow!("Too many active pairing invitations. Wait for one to expire and retry"));
        }
        let code = loop {
            let n: u32 = rand::rng().random_range(0..1_000_000);
            let code = format!("{n:06}");
            if !codes.contains_key(&code) {
                break code;
            }
        };
        let expires_at = Utc::now() + Duration::minutes(10);
        let id = Uuid::new_v4();
        codes.insert(
            code.clone(),
            Pending {
                id,
                label: params.label.unwrap_or_else(|| "paired device".into()),
                expires_at,
                purpose,
                require_approval: purpose == Purpose::Device && params.require_approval,
                grant: Grant { role, scopes, token_expires_in_secs: params.expires_in_secs, allowed_machines, allowed_projects },
            },
        );
        Ok((code, expires_at, id))
    }

    /// Where the device invitation `id` stands. Answers only for device codes, and only with
    /// what the host may already see in `access.tokens.list` or about who is asking to join:
    /// never the code, the claim, or the token.
    pub fn status(&self, id: Uuid) -> PairingStatusResult {
        let now = Utc::now();
        let answer = |state, expires_at, device, request| PairingStatusResult { state, expires_at, device, request };
        {
            let mut outcomes = self.outcomes.lock().unwrap_or_else(|p| p.into_inner());
            outcomes.retain(|_, remembered| remembered.at > now - Duration::minutes(JOIN_MEMORY_MINUTES));
            if let Some(remembered) = outcomes.get(&id) {
                return match remembered.outcome.clone() {
                    Outcome::Joined(device) => answer(PairingState::Joined, None, Some(device), None),
                    Outcome::Rejected(request) => answer(PairingState::Rejected, None, None, Some(request)),
                    Outcome::Cancelled => answer(PairingState::Cancelled, None, None, None),
                };
            }
        }
        {
            let mut claims = self.claims.lock().unwrap_or_else(|p| p.into_inner());
            claims.retain(|_, claim| claim.expires_at > now);
            if let Some(claim) = claims.values().find(|claim| claim.id == id) {
                let state = match claim.decision {
                    Decision::Waiting => PairingState::AwaitingApproval,
                    Decision::Approved => PairingState::Approved,
                    Decision::Rejected => PairingState::Rejected,
                };
                return answer(state, Some(claim.expires_at), None, Some(claim.request.clone()));
            }
        }
        let mut codes = self.codes.lock().unwrap_or_else(|p| p.into_inner());
        codes.retain(|_, p| p.expires_at > now);
        match codes.values().find(|p| p.id == id && p.purpose == Purpose::Device) {
            Some(pending) => answer(PairingState::Pending, Some(pending.expires_at), None, None),
            None => answer(PairingState::Expired, None, None, None),
        }
    }

    fn remember(&self, id: Uuid, outcome: Outcome) {
        let mut outcomes = self.outcomes.lock().unwrap_or_else(|p| p.into_inner());
        let now = Utc::now();
        outcomes.retain(|_, remembered| remembered.at > now - Duration::minutes(JOIN_MEMORY_MINUTES));
        while outcomes.len() >= MAX_REMEMBERED_JOINS {
            let Some(oldest) = outcomes.iter().min_by_key(|(_, remembered)| remembered.at).map(|(id, _)| *id) else { break };
            outcomes.remove(&oldest);
        }
        outcomes.insert(id, Remembered { outcome, at: now });
    }

    /// Let the device waiting on invitation `id` collect its token. Approving twice is harmless;
    /// a rejected or lapsed request cannot be approved.
    pub fn approve(&self, id: Uuid) -> Result<PairingStatusResult, RpcError> {
        {
            let mut claims = self.claims.lock().unwrap_or_else(|p| p.into_inner());
            claims.retain(|_, claim| claim.expires_at > Utc::now());
            let Some(claim) = claims.values_mut().find(|claim| claim.id == id) else {
                return Err(RpcError::not_found("pairing request waiting for approval"));
            };
            if claim.decision == Decision::Rejected {
                return Err(RpcError::invalid_params("this pairing request was already rejected"));
            }
            claim.decision = Decision::Approved;
        }
        Ok(self.status(id))
    }

    /// Refuse the device waiting on invitation `id`. Also works after approving, until the device
    /// has collected its token; after that, revoke the token instead.
    pub fn reject(&self, id: Uuid) -> Result<PairingStatusResult, RpcError> {
        let request = self.refuse_claim(id).ok_or_else(|| self.not_waiting(id))?;
        self.remember(id, Outcome::Rejected(request));
        Ok(self.status(id))
    }

    /// Withdraw invitation `id` before a device has joined with it: an unused code stops working,
    /// and a device waiting for approval is refused.
    pub fn cancel(&self, id: Uuid) -> Result<PairingStatusResult, RpcError> {
        let removed = {
            let mut codes = self.codes.lock().unwrap_or_else(|p| p.into_inner());
            codes.retain(|_, p| p.expires_at > Utc::now());
            let code = codes.iter().find(|(_, p)| p.id == id && p.purpose == Purpose::Device).map(|(code, _)| code.clone());
            code.and_then(|code| codes.remove(&code)).is_some()
        };
        if !removed && self.refuse_claim(id).is_none() {
            return Err(self.not_waiting(id));
        }
        self.remember(id, Outcome::Cancelled);
        Ok(self.status(id))
    }

    /// Mark the live request for `id` rejected, so the device learns it at its next poll.
    fn refuse_claim(&self, id: Uuid) -> Option<PairingRequest> {
        let mut claims = self.claims.lock().unwrap_or_else(|p| p.into_inner());
        claims.retain(|_, claim| claim.expires_at > Utc::now());
        let claim = claims.values_mut().find(|claim| claim.id == id && claim.decision != Decision::Rejected)?;
        claim.decision = Decision::Rejected;
        Some(claim.request.clone())
    }

    fn not_waiting(&self, id: Uuid) -> RpcError {
        match self.status(id).state {
            PairingState::Joined => RpcError::invalid_params("a device already joined with this invitation; revoke its token instead"),
            PairingState::Rejected | PairingState::Cancelled => RpcError::invalid_params("this invitation was already refused"),
            _ => RpcError::not_found("pairing invitation"),
        }
    }

    /// Count an attempt against per-source fairness (5/min per source IP) and global ceiling (20/min).
    /// Checked per-source first so one noisy client cannot exhaust the global budget for other sources.
    fn spend_attempt(&self, source: Option<IpAddr>) -> Result<()> {
        let mut attempts = self.attempts.lock().unwrap_or_else(|p| p.into_inner());
        let now = Utc::now();
        let cutoff = now - Duration::minutes(1);
        while attempts.global.front().is_some_and(|at| *at <= cutoff) {
            attempts.global.pop_front();
        }
        if attempts.by_source.len() >= MAX_TRACKED_PAIRING_SOURCES {
            attempts.by_source.retain(|_, hits| hits.back().is_some_and(|at| *at > cutoff));
            if attempts.by_source.len() >= MAX_TRACKED_PAIRING_SOURCES && !attempts.by_source.contains_key(&source) {
                return Err(PairingRateLimited.into());
            }
        }
        {
            let source_hits = attempts.by_source.entry(source).or_default();
            while source_hits.front().is_some_and(|at| *at <= cutoff) {
                source_hits.pop_front();
            }
            if source_hits.len() >= MAX_PAIRING_ATTEMPTS_PER_SOURCE {
                return Err(PairingRateLimited.into());
            }
        }
        if attempts.global.len() >= MAX_PAIRING_ATTEMPTS_GLOBAL {
            return Err(PairingRateLimited.into());
        }
        attempts.by_source.entry(source).or_default().push_back(now);
        attempts.global.push_back(now);
        Ok(())
    }

    fn take(&self, code: &str, purpose: Purpose) -> Result<Pending> {
        let mut codes = self.codes.lock().unwrap();
        codes.retain(|_, p| p.expires_at > Utc::now());
        match codes.get(code.trim()) {
            Some(pending) if pending.purpose == purpose => Ok(codes.remove(code.trim()).expect("just found")),
            _ => Err(anyhow!("pairing code is invalid or expired")),
        }
    }

    /// Exchange a code for a new token. Returns the raw token, role, scopes, and attenuation constraints.
    #[cfg(test)]
    pub fn redeem(&self, store: &Store, code: &str, device_name: Option<String>) -> Result<RedeemedPairing> {
        match self.redeem_from(store, code, device_name, None)? {
            PairOutcome::Paired(redeemed) => Ok(redeemed),
            PairOutcome::AwaitingApproval { .. } => Err(anyhow!("this code needs approval")),
        }
    }

    /// Use a code, attributing the attempt to `source` for per-IP fairness. A code that needs
    /// approval is spent here too, but yields only a claim; nothing is granted until the host approves.
    pub fn redeem_from(&self, store: &Store, code: &str, device_name: Option<String>, source: Option<IpAddr>) -> Result<PairOutcome> {
        self.spend_attempt(source)?;
        // Refused before the code is spent, so the device can retry under another name.
        if device_name.as_deref().is_some_and(crate::auth::is_reserved_label) {
            return Err(ReservedDeviceName.into());
        }
        if self.waiting_claims_full() {
            return Err(anyhow!("Too many devices are waiting for approval on this host. Try again later"));
        }
        let pending = self.take(code, Purpose::Device)?;
        let label = device_name.unwrap_or(pending.label);
        if pending.require_approval {
            let claim = crate::auth::generate();
            let now = Utc::now();
            let expires_at = now + Duration::minutes(CLAIM_MINUTES);
            let request = PairingRequest { label, role: pending.grant.role, source: source.map(|ip| ip.to_string()), requested_at: now };
            self.claims.lock().unwrap_or_else(|p| p.into_inner()).insert(
                crate::auth::hash(&claim),
                Claim { id: pending.id, request, expires_at, decision: Decision::Waiting, grant: pending.grant },
            );
            return Ok(PairOutcome::AwaitingApproval { claim, expires_at });
        }
        self.mint(store, pending.id, label, pending.grant).map(PairOutcome::Paired)
    }

    fn waiting_claims_full(&self) -> bool {
        let mut claims = self.claims.lock().unwrap_or_else(|p| p.into_inner());
        claims.retain(|_, claim| claim.expires_at > Utc::now());
        claims.len() >= MAX_WAITING_CLAIMS
    }

    /// A waiting device asks whether it may join. Once approved, the first poll mints its token
    /// and forgets the claim, so the token is handed out once and never held here.
    pub fn collect(&self, store: &Store, claim: &str) -> Result<ClaimAnswer> {
        let key = crate::auth::hash(claim.trim());
        let approved = {
            let mut claims = self.claims.lock().unwrap_or_else(|p| p.into_inner());
            claims.retain(|_, claim| claim.expires_at > Utc::now());
            match claims.get(&key).map(|claim| (claim.decision, claim.expires_at)) {
                None => return Err(anyhow!("pairing request is unknown or expired")),
                Some((Decision::Waiting, expires_at)) => return Ok(ClaimAnswer::Waiting { expires_at }),
                Some((Decision::Rejected, _)) => {
                    claims.remove(&key);
                    return Err(PairingRejected.into());
                }
                Some((Decision::Approved, _)) => claims.remove(&key).expect("just found"),
            }
        };
        self.mint(store, approved.id, approved.request.label, approved.grant).map(ClaimAnswer::Paired)
    }

    fn mint(&self, store: &Store, id: Uuid, label: String, grant: Grant) -> Result<RedeemedPairing> {
        let token = crate::auth::generate();
        let token_id = Uuid::now_v7();
        let expires_at = grant.token_expires_in_secs.map(|secs| Utc::now() + Duration::seconds(secs.min(i64::MAX as u64 / 2) as i64));
        store.token_insert_with(
            token_id,
            &crate::auth::hash(&token),
            &label,
            &grant.scopes,
            Some(grant.role),
            expires_at,
            grant.allowed_machines.as_deref(),
            grant.allowed_projects.as_deref(),
        )?;
        self.remember(id, Outcome::Joined(PairedDevice { token_id, label, role: grant.role, joined_at: Utc::now() }));
        Ok(RedeemedPairing {
            token,
            scopes: grant.scopes,
            role: grant.role,
            expires_at,
            allowed_machines: grant.allowed_machines,
            allowed_projects: grant.allowed_projects,
        })
    }

    /// Spend a machine code shown by `network.code.create`, attributing the attempt to `source`.
    pub fn redeem_machine_code_from(&self, code: &str, source: Option<IpAddr>) -> Result<()> {
        self.spend_attempt(source)?;
        self.take(code, Purpose::Machine).map(|_| ())
    }
}

const STEP_UP_CHALLENGE_TTL_SECS: i64 = 300;
const STEP_UP_DEFAULT_TTL_SECS: u64 = 300;
const STEP_UP_MAX_TTL_SECS: u64 = 900;
const MAX_STEP_UP_CHALLENGES: usize = 256;

struct StepUpChallenge {
    token_id: Uuid,
    code: String,
    expires_at: DateTime<Utc>,
}

/// Short-lived step-up confirmation grants for remote clients invoking privileged operations.
#[derive(Default)]
pub struct StepUp {
    challenges: Mutex<HashMap<Uuid, StepUpChallenge>>,
    grants: Mutex<HashMap<Uuid, DateTime<Utc>>>,
}

impl StepUp {
    pub fn request(&self, token_id: Uuid) -> Result<StepUpRequestResult> {
        let mut challenges = self.challenges.lock().unwrap();
        let now = Utc::now();
        challenges.retain(|_, c| c.expires_at > now);
        if challenges.len() >= MAX_STEP_UP_CHALLENGES {
            return Err(anyhow!("Too many pending step-up confirmations. Wait for one to expire and retry"));
        }
        let challenge_id = Uuid::now_v7();
        let n: u32 = rand::rng().random_range(0..1_000_000);
        let code = format!("{n:06}");
        let expires_at = now + Duration::seconds(STEP_UP_CHALLENGE_TTL_SECS);
        challenges.insert(challenge_id, StepUpChallenge { token_id, code: code.clone(), expires_at });
        Ok(StepUpRequestResult { challenge_id, code, expires_at })
    }

    pub fn confirm(&self, store: &Store, params: StepUpConfirmParams) -> Result<StepUpConfirmResult, RpcError> {
        if params.ttl_secs == Some(0) {
            return Err(RpcError::invalid_params("ttl_secs must be positive"));
        }
        let ttl = params.ttl_secs.unwrap_or(STEP_UP_DEFAULT_TTL_SECS).min(STEP_UP_MAX_TTL_SECS) as i64;
        let now = Utc::now();

        let token_id = if let Some(challenge_id) = params.challenge_id {
            let mut challenges = self.challenges.lock().unwrap();
            challenges.retain(|_, c| c.expires_at > now);
            let Some(entry) = challenges.get(&challenge_id) else {
                return Err(RpcError::not_found("step-up challenge"));
            };
            if let Some(code) = params.code.as_deref()
                && code.trim() != entry.code
            {
                return Err(RpcError::invalid_params("invalid step-up confirmation code"));
            }
            let entry = challenges.remove(&challenge_id).expect("just verified");
            entry.token_id
        } else if let Some(token_id) = params.token_id {
            token_id
        } else {
            return Err(RpcError::invalid_params("challenge_id or token_id is required"));
        };

        if !store.token_is_active(token_id).map_err(RpcError::internal)? {
            return Err(RpcError::not_found("active token"));
        }

        let expires_at = now + Duration::seconds(ttl);
        let mut grants = self.grants.lock().unwrap();
        grants.retain(|_, exp| *exp > now);
        grants.insert(token_id, expires_at);
        Ok(StepUpConfirmResult { token_id, expires_at })
    }

    pub fn is_confirmed(&self, token_id: Uuid) -> bool {
        let mut grants = self.grants.lock().unwrap();
        let now = Utc::now();
        grants.retain(|_, exp| *exp > now);
        grants.get(&token_id).is_some_and(|exp| *exp > now)
    }

    pub fn revoke(&self, token_id: Uuid) {
        self.grants.lock().unwrap().remove(&token_id);
        self.challenges.lock().unwrap().retain(|_, c| c.token_id != token_id);
    }
}

struct Ticket {
    principal: crate::auth::Principal,
    expires_at: DateTime<Utc>,
}

/// Browser WebSockets cannot set authorization headers. Exchange the device
/// credential over HTTP for a single-use ticket, never a long-lived URL token.
#[derive(Default)]
pub struct Tickets(Mutex<HashMap<String, Ticket>>);

impl Tickets {
    pub fn create(&self, principal: crate::auth::Principal) -> Result<String> {
        if principal.is_expired() {
            return Err(anyhow!("Device token expired"));
        }
        let mut tickets = self.0.lock().unwrap();
        tickets.retain(|_, ticket| ticket.expires_at > Utc::now());
        if tickets.len() >= 1024 {
            return Err(anyhow!("Too many pending connections; retry shortly"));
        }
        let raw = crate::auth::generate();
        tickets.insert(crate::auth::hash(&raw), Ticket { principal, expires_at: Utc::now() + Duration::seconds(30) });
        Ok(raw)
    }

    pub fn redeem(&self, store: &Store, raw: &str) -> Result<Option<crate::auth::Principal>> {
        let Some(ticket) = self.0.lock().unwrap().remove(&crate::auth::hash(raw)) else { return Ok(None) };
        if ticket.expires_at <= Utc::now() || ticket.principal.is_expired() || !store.token_is_active(ticket.principal.token_id)? {
            return Ok(None);
        }
        Ok(Some(ticket.principal))
    }
}

/// Every address the daemon listens on: the primary listener plus any opened
/// at runtime through `access.exposure.set`.
pub async fn listeners(state: &crate::state::AppState) -> Vec<std::net::SocketAddr> {
    let primary = *state.listen_addr.read().unwrap();
    let mut listeners: Vec<_> = primary.into_iter().collect();
    listeners.extend(state.exposure.extra_addrs().await);
    listeners
}

/// Validate and filter advertised daemon endpoints: plain `ws://`/`http://` is permitted only on
/// loopback, Tailscale, or private LAN addresses; public hosts must use TLS (`wss://`/`https://`).
/// Discovered tunnel fake-IP addresses (198.18.0.0/15) are rejected here as well as in discovery,
/// so no discovery path can lead an invitation with one.
pub fn filter_advertised_endpoints(urls: Vec<String>) -> Vec<String> {
    filter_advertised_endpoints_inner(urls, false)
}

/// Like [`filter_advertised_endpoints`] for addresses the user explicitly configured as the
/// advertised address: a deliberate choice in the tunnel fake-IP range is still honored, since
/// that range is not reachable from the public internet and the user may genuinely route
/// through it.
fn filter_configured_endpoints(urls: Vec<String>) -> Vec<String> {
    filter_advertised_endpoints_inner(urls, true)
}

fn filter_advertised_endpoints_inner(urls: Vec<String>, configured: bool) -> Vec<String> {
    urls.into_iter().filter(|raw| is_safe_advertised_endpoint(raw, configured)).collect()
}

fn is_safe_advertised_endpoint(raw: &str, configured: bool) -> bool {
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return false;
    }
    match url.scheme() {
        "https" | "wss" => url.host_str().is_some(),
        "http" | "ws" => {
            let Some(host) = url.host_str() else {
                return false;
            };
            let stripped = host.trim_start_matches('[').trim_end_matches(']');
            if stripped.eq_ignore_ascii_case("localhost")
                || stripped.to_ascii_lowercase().ends_with(".localhost")
                || stripped.to_ascii_lowercase().ends_with(".ts.net")
                || stripped.to_ascii_lowercase().ends_with(".local")
                || stripped.to_ascii_lowercase().ends_with(".lan")
                || !stripped.contains('.') && !stripped.contains(':')
            {
                return true;
            }
            if let Ok(ip) = stripped.parse::<std::net::IpAddr>() {
                return match ip {
                    std::net::IpAddr::V4(v4) => {
                        let o = v4.octets();
                        v4.is_loopback()
                            || v4.is_private()
                            || v4.is_link_local()
                            || (o[0] == 100 && (64..=127).contains(&o[1]))
                            || (configured && crate::discovery::is_tunnel_fake_ip(v4))
                    }
                    std::net::IpAddr::V6(v6) => {
                        let seg = v6.segments();
                        v6.is_loopback() || ((seg[0] & 0xfe00) == 0xfc00) || ((seg[0] & 0xffc0) == 0xfe80)
                    }
                };
            }
            false
        }
        _ => false,
    }
}

fn endpoint_rank(raw: &str, mode: koko_protocol::TailscaleAccessMode) -> u8 {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return 10;
    };
    let secure = matches!(url.scheme(), "wss" | "https");
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']).to_ascii_lowercase();
    let is_loopback = host == "localhost" || host.ends_with(".localhost") || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    if is_loopback {
        return 9;
    }
    let is_ts_dns = host.ends_with(".ts.net");
    let is_ts_ip = host.parse::<IpAddr>().is_ok_and(|ip| match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 100 && (64..=127).contains(&o[1])
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
    });
    match mode {
        koko_protocol::TailscaleAccessMode::MagicDnsHttps => {
            if secure && is_ts_dns {
                0
            } else if secure {
                1
            } else if is_ts_dns {
                2
            } else if is_ts_ip {
                3
            } else {
                4
            }
        }
        koko_protocol::TailscaleAccessMode::MagicDnsWs => {
            if !secure && is_ts_dns {
                0
            } else if secure && is_ts_dns {
                1
            } else if secure {
                2
            } else if is_ts_ip {
                3
            } else {
                4
            }
        }
        koko_protocol::TailscaleAccessMode::TailscaleIpWs => {
            if !secure && is_ts_ip {
                0
            } else if !secure && is_ts_dns {
                1
            } else if secure && is_ts_dns {
                2
            } else if secure {
                3
            } else {
                4
            }
        }
    }
}

pub fn prioritize_endpoints(mut endpoints: Vec<String>, mode: koko_protocol::TailscaleAccessMode) -> Vec<String> {
    endpoints.sort_by_key(|endpoint| endpoint_rank(endpoint, mode));
    endpoints
}

/// Explicit advertised URLs take precedence; otherwise discover the current
/// interfaces and Tailscale proxy for this daemon's actual listeners.
pub async fn endpoints(state: &crate::state::AppState) -> Vec<String> {
    let configured = state.advertised_urls.read().unwrap().clone();
    if !configured.is_empty() {
        return filter_configured_endpoints(configured);
    }
    let mode = state.settings.get().access.tailscale_mode;
    prioritize_endpoints(filter_advertised_endpoints(crate::discovery::endpoints(&listeners(state).await).await), mode)
}

pub async fn exposure(state: &crate::state::AppState) -> koko_protocol::methods::Exposure {
    let primary = *state.listen_addr.read().unwrap();
    let access = state.settings.get().access;
    match primary {
        Some(primary) => state.exposure.status(primary, &access).await,
        None => koko_protocol::methods::Exposure { tailscale_mode: access.tailscale_mode, ..Default::default() },
    }
}

/// Open or close Tailscale access and remember the choice and mode in settings.
pub async fn set_exposure(
    state: &crate::state::AppState,
    tailscale: bool,
    mode: Option<koko_protocol::TailscaleAccessMode>,
) -> Result<koko_protocol::methods::Exposure> {
    let primary = (*state.listen_addr.read().unwrap()).ok_or_else(|| anyhow!("The daemon is still starting"))?;
    let current = state.settings.get().access;
    let target_mode = mode.unwrap_or(current.tailscale_mode);
    let serve_port = state.exposure.apply_access(primary, tailscale, target_mode, current.tailscale_serve_port).await?;
    state.settings.update(|existing| {
        (existing.access.tailscale != tailscale
            || existing.access.tailscale_mode != target_mode
            || existing.access.tailscale_serve_port != serve_port)
            .then(|| {
                let mut next = existing.clone();
                next.access.tailscale = tailscale;
                next.access.tailscale_mode = target_mode;
                next.access.tailscale_serve_port = serve_port;
                (next, ())
            })
    })?;
    Ok(state.exposure.status(primary, &state.settings.get().access).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_limits_guesses_and_expires_codes() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();
        let (code, _) = pairing.create(None).unwrap();
        pairing.codes.lock().unwrap().get_mut(&code).unwrap().expires_at = Utc::now() - Duration::seconds(1);
        assert!(pairing.redeem(&store, &code, None).is_err());
        for _ in 0..4 {
            assert!(pairing.redeem(&store, "bad", None).is_err());
        }
        assert!(pairing.redeem(&store, "bad", None).unwrap_err().is::<PairingRateLimited>());
    }

    #[test]
    fn pairing_status_follows_a_code_without_revealing_or_redeeming_it() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();
        let (code, expires_at, id) =
            pairing.create_tracked(PairingCreateParams { label: Some("invite".into()), ..Default::default() }).unwrap();
        let pending = pairing.status(id);
        assert_eq!(pending.state, PairingState::Pending);
        assert_eq!(pending.expires_at, Some(expires_at));
        assert!(pending.device.is_none());
        let wire = serde_json::to_string(&pending).unwrap();
        assert!(!wire.contains(&code), "status never carries the code: {wire}");

        // The id is a lookup handle only: it is not a code, and trying it does not spend the real one.
        assert!(pairing.redeem(&store, &id.to_string(), None).is_err());
        assert_eq!(pairing.status(id).state, PairingState::Pending);

        let redeemed = pairing.redeem(&store, &code, Some("Pixel".into())).unwrap();
        let joined = pairing.status(id);
        assert_eq!(joined.state, PairingState::Joined);
        let device = joined.device.unwrap();
        assert_eq!(device.label, "Pixel");
        assert_eq!(device.role, ClientRole::Agent);
        // The id it reports is the token the device actually holds, so revoking it removes that device.
        let principal = crate::auth::authenticate(&store, &redeemed.token).unwrap().unwrap();
        assert_eq!(device.token_id, principal.token_id);
        let wire = serde_json::to_string(&pairing.status(id)).unwrap();
        assert!(!wire.contains(&redeemed.token) && !wire.contains(&code), "status never carries secrets: {wire}");

        // Still single-use, and reporting a join changes nothing about that.
        assert!(pairing.redeem(&store, &code, None).is_err());
        assert_eq!(pairing.status(id).state, PairingState::Joined);

        // Unknown ids, expired codes and machine codes all read as expired.
        assert_eq!(pairing.status(Uuid::new_v4()).state, PairingState::Expired);
        let (late, _, late_id) = pairing.create_tracked(PairingCreateParams::default()).unwrap();
        pairing.codes.lock().unwrap().get_mut(&late).unwrap().expires_at = Utc::now() - Duration::seconds(1);
        assert_eq!(pairing.status(late_id).state, PairingState::Expired);
        let (_, _, machine_id) = pairing.create_for(Purpose::Machine, PairingCreateParams::default()).unwrap();
        assert_eq!(pairing.status(machine_id).state, PairingState::Expired);
    }

    #[test]
    fn pairing_status_remembers_a_bounded_number_of_recent_joins() {
        let pairing = Pairing::default();
        let device = || PairedDevice { token_id: Uuid::now_v7(), label: "d".into(), role: ClientRole::Agent, joined_at: Utc::now() };
        let stale = Uuid::new_v4();
        pairing.remember(stale, Outcome::Joined(device()));
        pairing.outcomes.lock().unwrap().get_mut(&stale).unwrap().at = Utc::now() - Duration::minutes(JOIN_MEMORY_MINUTES + 1);
        assert_eq!(pairing.status(stale).state, PairingState::Expired);
        let first = Uuid::new_v4();
        pairing.remember(first, Outcome::Joined(device()));
        pairing.outcomes.lock().unwrap().get_mut(&first).unwrap().at = Utc::now() - Duration::minutes(1);
        for _ in 0..MAX_REMEMBERED_JOINS {
            pairing.remember(Uuid::new_v4(), Outcome::Joined(device()));
        }
        assert_eq!(pairing.outcomes.lock().unwrap().len(), MAX_REMEMBERED_JOINS);
        assert_eq!(pairing.status(first).state, PairingState::Expired, "the oldest outcome is dropped first");
    }

    fn approval_code(pairing: &Pairing, role: ClientRole) -> (String, Uuid) {
        let (code, _, id) = pairing
            .create_tracked(PairingCreateParams { role: Some(role), allow_elevated: true, require_approval: true, ..Default::default() })
            .unwrap();
        (code, id)
    }

    fn ask(pairing: &Pairing, store: &Store, code: &str, name: &str, ip: &str) -> String {
        match pairing.redeem_from(store, code, Some(name.into()), Some(ip.parse().unwrap())).unwrap() {
            PairOutcome::AwaitingApproval { claim, .. } => claim,
            PairOutcome::Paired(_) => panic!("a code that needs approval must not mint a token"),
        }
    }

    #[test]
    fn a_code_that_needs_approval_grants_nothing_until_the_host_approves() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();
        let (code, id) = approval_code(&pairing, ClientRole::Agent);
        let tokens_before = store.tokens_list().unwrap().len();
        let claim = ask(&pairing, &store, &code, "Pixel", "10.0.0.7");

        // Spent and waiting: no token exists, the code is gone, and the host sees who asks.
        assert_eq!(store.tokens_list().unwrap().len(), tokens_before, "no token before approval");
        assert!(pairing.redeem(&store, &code, None).is_err(), "the code is single-use even while waiting");
        let waiting = pairing.status(id);
        assert_eq!(waiting.state, PairingState::AwaitingApproval);
        let request = waiting.request.clone().unwrap();
        assert_eq!((request.label.as_str(), request.role, request.source.as_deref()), ("Pixel", ClientRole::Agent, Some("10.0.0.7")));
        let wire = serde_json::to_string(&waiting).unwrap();
        assert!(!wire.contains(&claim) && !wire.contains(&code), "status never carries the claim or the code: {wire}");
        assert!(matches!(pairing.collect(&store, &claim).unwrap(), ClaimAnswer::Waiting { .. }));

        // The id and the code cannot stand in for the claim.
        assert!(pairing.collect(&store, &id.to_string()).is_err());
        assert!(pairing.collect(&store, &code).is_err());

        pairing.approve(id).unwrap();
        assert_eq!(pairing.status(id).state, PairingState::Approved);
        assert_eq!(store.tokens_list().unwrap().len(), tokens_before, "approval alone mints nothing");
        let ClaimAnswer::Paired(redeemed) = pairing.collect(&store, &claim).unwrap() else { panic!("approved claim must pair") };
        assert_eq!(redeemed.role, ClientRole::Agent);
        let principal = crate::auth::authenticate(&store, &redeemed.token).unwrap().unwrap();
        let joined = pairing.status(id);
        assert_eq!(joined.state, PairingState::Joined);
        assert_eq!(joined.device.unwrap().token_id, principal.token_id);

        // Collected once: the claim cannot mint a second token, and the request is no longer open.
        assert!(pairing.collect(&store, &claim).is_err());
        assert_eq!(store.tokens_list().unwrap().len(), tokens_before + 1);
        assert!(pairing.reject(id).is_err(), "a joined device is revoked, not rejected");
        assert!(pairing.cancel(id).is_err());
    }

    #[test]
    fn a_rejected_or_cancelled_request_never_becomes_a_token() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();

        let (code, id) = approval_code(&pairing, ClientRole::Admin);
        let claim = ask(&pairing, &store, &code, "Stranger", "10.0.0.8");
        let rejected = pairing.reject(id).unwrap();
        assert_eq!(rejected.state, PairingState::Rejected);
        assert_eq!(rejected.request.unwrap().role, ClientRole::Admin);
        assert!(pairing.approve(id).is_err(), "a rejection cannot be turned into an approval");
        assert!(pairing.collect(&store, &claim).unwrap_err().is::<PairingRejected>());
        assert!(pairing.collect(&store, &claim).is_err());
        assert_eq!(pairing.status(id).state, PairingState::Rejected);

        // Changing one's mind after approving still works until the device collects.
        let (code, id) = approval_code(&pairing, ClientRole::Agent);
        let claim = ask(&pairing, &store, &code, "Laptop", "10.0.0.9");
        pairing.approve(id).unwrap();
        pairing.reject(id).unwrap();
        assert!(pairing.collect(&store, &claim).unwrap_err().is::<PairingRejected>());

        // Cancelling a waiting request refuses it too.
        let (code, id) = approval_code(&pairing, ClientRole::Agent);
        let claim = ask(&pairing, &store, &code, "Tablet", "10.0.0.10");
        assert_eq!(pairing.cancel(id).unwrap().state, PairingState::Cancelled);
        assert!(pairing.collect(&store, &claim).unwrap_err().is::<PairingRejected>());
        assert!(store.tokens_list().unwrap().is_empty(), "nothing refused was ever granted");

        // A lapsed request cannot be approved or collected.
        let (code, id) = approval_code(&pairing, ClientRole::Agent);
        let claim = ask(&pairing, &store, &code, "Old", "10.0.0.11");
        pairing.claims.lock().unwrap().values_mut().for_each(|c| c.expires_at = Utc::now() - Duration::seconds(1));
        assert!(pairing.approve(id).is_err());
        assert!(pairing.collect(&store, &claim).is_err());
        assert_eq!(pairing.status(id).state, PairingState::Expired);

        // Unknown ids cannot be approved, rejected or cancelled.
        let stranger = Uuid::new_v4();
        assert!(pairing.approve(stranger).is_err() && pairing.reject(stranger).is_err() && pairing.cancel(stranger).is_err());
    }

    #[test]
    fn cancelling_an_unused_code_stops_it_working() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();
        let (code, _, id) = pairing.create_tracked(PairingCreateParams::default()).unwrap();
        assert_eq!(pairing.cancel(id).unwrap().state, PairingState::Cancelled);
        assert!(pairing.redeem(&store, &code, None).is_err(), "a cancelled code cannot be used");
        assert!(pairing.cancel(id).is_err(), "cancelling twice says it was already refused");
        assert_eq!(pairing.status(id).state, PairingState::Cancelled);

        // A code that joined cannot be cancelled after the fact; its token is revoked instead.
        let (code, _, id) = pairing.create_tracked(PairingCreateParams::default()).unwrap();
        pairing.redeem(&store, &code, None).unwrap();
        assert!(pairing.cancel(id).is_err());

        // Machine codes are not device invitations and cannot be cancelled by their (hidden) id.
        let (_, _, machine_id) = pairing.create_for(Purpose::Machine, PairingCreateParams::default()).unwrap();
        assert!(pairing.cancel(machine_id).is_err());
        // Only device codes can ask for approval.
        let (machine, _, _) =
            pairing.create_for(Purpose::Machine, PairingCreateParams { require_approval: true, ..Default::default() }).unwrap();
        assert!(!pairing.codes.lock().unwrap()[&machine].require_approval);
    }

    #[test]
    fn devices_waiting_for_approval_are_bounded() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();
        for n in 0..MAX_WAITING_CLAIMS {
            let (code, _) = approval_code(&pairing, ClientRole::Agent);
            let ip = format!("10.{}.{}.1", n / 200, n % 200);
            ask(&pairing, &store, &code, "d", &ip);
            pairing.attempts.lock().unwrap().global.clear();
        }
        let (code, id) = approval_code(&pairing, ClientRole::Agent);
        assert!(pairing.redeem_from(&store, &code, None, Some("10.9.9.9".parse().unwrap())).is_err());
        assert_eq!(pairing.status(id).state, PairingState::Pending, "a refused attempt does not spend the code");
    }

    #[test]
    fn pairing_bounds_pending_codes_and_labels() {
        let pairing = Pairing::default();
        assert!(pairing.create(Some("x".repeat(MAX_PAIRING_LABEL_BYTES + 1))).is_err());
        for _ in 0..MAX_PAIRING_CODES {
            pairing.create(None).unwrap();
        }
        assert!(pairing.create(None).is_err());
        assert_eq!(pairing.codes.lock().unwrap().len(), MAX_PAIRING_CODES);
    }

    #[test]
    fn tickets_expire_and_cannot_revive_revoked_devices() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();
        let (code, _) = pairing.create(None).unwrap();
        let redeemed = pairing.redeem(&store, &code, None).unwrap();
        let principal = crate::auth::authenticate(&store, &redeemed.token).unwrap().unwrap();
        let tickets = Tickets::default();
        let replay = tickets.create(principal.clone()).unwrap();
        assert!(tickets.redeem(&store, &replay).unwrap().is_some(), "single-use ticket succeeds once");
        assert!(tickets.redeem(&store, &replay).unwrap().is_none(), "single-use ticket replay is rejected");
        let raw = tickets.create(principal.clone()).unwrap();
        tickets.0.lock().unwrap().get_mut(&crate::auth::hash(&raw)).unwrap().expires_at = Utc::now() - Duration::seconds(1);
        assert!(tickets.redeem(&store, &raw).unwrap().is_none());
        let raw = tickets.create(principal.clone()).unwrap();
        store.token_revoke(principal.token_id).unwrap();
        assert!(tickets.redeem(&store, &raw).unwrap().is_none());
    }

    #[test]
    fn pairing_respects_roles_expiry_and_allow_lists_and_step_up_expires() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();
        let proj = Uuid::now_v7().to_string();

        // Default role is Agent: no direct terminal, NetworkAdmin, or AccountsWrite.
        let (code, _) = pairing.create(Some("phone".into())).unwrap();
        let agent = pairing.redeem(&store, &code, None).unwrap();
        assert_eq!(agent.role, ClientRole::Agent);
        assert_eq!(agent.scopes, ClientRole::Agent.scopes());
        assert!(!agent.scopes.contains(&Scope::TerminalOperate));
        assert!(!agent.scopes.contains(&Scope::NetworkAdmin));
        assert!(!agent.scopes.contains(&Scope::AccountsWrite));
        assert!(pairing.create_with(PairingCreateParams { role: Some(ClientRole::Operator), ..Default::default() }).is_err());
        let (code, _) = pairing
            .create_with(PairingCreateParams { role: Some(ClientRole::Operator), allow_elevated: true, ..Default::default() })
            .unwrap();
        let op = pairing.redeem(&store, &code, None).unwrap();
        assert_eq!(op.role, ClientRole::Operator);
        assert_eq!(op.scopes, ClientRole::Operator.scopes());

        // Viewer with expiry + allow lists.
        let (code, _) = pairing
            .create_with(PairingCreateParams {
                label: Some("tablet".into()),
                role: Some(ClientRole::Viewer),
                expires_in_secs: Some(60),
                allowed_machines: Some(vec!["m1".into()]),
                allowed_projects: Some(vec![proj.clone()]),
                allow_elevated: false,
                require_approval: false,
            })
            .unwrap();
        let viewer = pairing.redeem(&store, &code, None).unwrap();
        assert_eq!(viewer.role, ClientRole::Viewer);
        assert_eq!(viewer.scopes, ClientRole::Viewer.scopes());
        assert!(viewer.expires_at.is_some());
        assert_eq!(viewer.allowed_machines.as_deref(), Some(["m1".to_string()].as_slice()));
        assert_eq!(viewer.allowed_projects.as_deref(), Some([proj].as_slice()));

        // Expired token is rejected at authenticate() and Tickets::redeem().
        let exp_id = Uuid::now_v7();
        let exp_raw = "kbn_expired_short";
        store
            .token_insert_with(
                exp_id,
                &crate::auth::hash(exp_raw),
                "short-lived",
                ClientRole::Viewer.scopes(),
                Some(ClientRole::Viewer),
                Some(Utc::now() + Duration::milliseconds(60)),
                None,
                None,
            )
            .unwrap();
        let p = crate::auth::authenticate(&store, exp_raw).unwrap().unwrap();
        let tickets = Tickets::default();
        let ticket = tickets.create(p).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(90));
        assert!(crate::auth::authenticate(&store, exp_raw).unwrap().is_none());
        assert!(tickets.redeem(&store, &ticket).unwrap().is_none());

        // StepUp request + confirm + wrong code rejection.
        let op_p = crate::auth::authenticate(&store, &op.token).unwrap().unwrap();
        let step_up = StepUp::default();
        let req = step_up.request(op_p.token_id).unwrap();
        assert!(!step_up.is_confirmed(op_p.token_id));
        assert!(
            step_up
                .confirm(
                    &store,
                    StepUpConfirmParams { challenge_id: Some(req.challenge_id), code: Some("wrong".into()), ..Default::default() }
                )
                .is_err()
        );
        step_up
            .confirm(&store, StepUpConfirmParams { challenge_id: Some(req.challenge_id), code: Some(req.code), ..Default::default() })
            .unwrap();
        assert!(step_up.is_confirmed(op_p.token_id));
        step_up.revoke(op_p.token_id);
        assert!(!step_up.is_confirmed(op_p.token_id));
    }

    #[test]
    fn advertised_endpoints_filter_rejects_public_cleartext_and_credentials() {
        let filtered = filter_advertised_endpoints(vec![
            "wss://node.example.com:4173/ws".into(),
            "ws://100.64.0.2:4173/ws".into(),
            "ws://192.168.1.20:4173/ws".into(),
            "ws://127.0.0.1:4173/ws".into(),
            "ws://203.0.113.10:4173/ws".into(),
            "ws://198.18.0.1:4173/ws".into(),
            "ws://198.19.0.1:4173/ws".into(),
            "http://example.com:4173".into(),
            "wss://user:pass@example.com/ws".into(),
            "ws://100.64.0.2:4173/ws?token=leak".into(),
        ]);
        assert_eq!(
            filtered,
            vec!["wss://node.example.com:4173/ws", "ws://100.64.0.2:4173/ws", "ws://192.168.1.20:4173/ws", "ws://127.0.0.1:4173/ws",]
        );
        // The same tunnel fake-IP address is honored when the user explicitly
        // configured it as the advertised address, and only then.
        assert_eq!(
            filter_configured_endpoints(vec!["ws://198.18.0.1:4173/ws".into(), "ws://203.0.113.10:4173/ws".into()]),
            vec!["ws://198.18.0.1:4173/ws"]
        );
    }

    #[test]
    fn pairing_per_source_fairness_and_global_ceiling() {
        let store = Store::open_in_memory().unwrap();
        let pairing = Pairing::default();
        let (valid_code, _) = pairing.create(Some("legit-phone".into())).unwrap();

        let attacker: IpAddr = "198.51.100.10".parse().unwrap();
        for _ in 0..MAX_PAIRING_ATTEMPTS_PER_SOURCE {
            assert!(pairing.redeem_from(&store, "invalid", None, Some(attacker)).is_err());
        }
        assert!(
            pairing.redeem_from(&store, "invalid", None, Some(attacker)).unwrap_err().is::<PairingRateLimited>(),
            "hostile IP is rate-limited after its own 5 attempts"
        );
        // Further rejected attempts from `attacker` must NOT consume another IP's global budget.
        for _ in 0..25 {
            assert!(pairing.redeem_from(&store, "invalid", None, Some(attacker)).unwrap_err().is::<PairingRateLimited>());
        }

        let legit: IpAddr = "198.51.100.20".parse().unwrap();
        let Ok(PairOutcome::Paired(redeemed)) = pairing.redeem_from(&store, &valid_code, None, Some(legit)) else {
            panic!("attacker budget must not starve legitimate IP")
        };
        assert!(crate::auth::authenticate(&store, &redeemed.token).unwrap().is_some());

        // Consume the rest of the global 20/min ceiling using distinct IPs (already spent: 5 + 1 = 6; remaining: 14).
        for oct in 21..=23 {
            let ip: IpAddr = format!("198.51.100.{oct}").parse().unwrap();
            let count = if oct == 23 { 4 } else { MAX_PAIRING_ATTEMPTS_PER_SOURCE };
            for _ in 0..count {
                let err = pairing.redeem_from(&store, "invalid", None, Some(ip)).unwrap_err();
                assert!(!err.is::<PairingRateLimited>(), "before global cap is reached");
            }
        }
        let overflow_ip: IpAddr = "198.51.100.99".parse().unwrap();
        assert!(
            pairing.redeem_from(&store, "invalid", None, Some(overflow_ip)).unwrap_err().is::<PairingRateLimited>(),
            "global ceiling rejects attempts across many distributed sources"
        );
    }

    #[test]
    fn pairing_single_use_is_atomic_under_concurrent_redemption() {
        use std::sync::{Arc, Barrier};

        let store = Arc::new(Store::open_in_memory().unwrap());
        let pairing = Arc::new(Pairing::default());
        let (code, _) = pairing.create(Some("race-device".into())).unwrap();

        let workers = 16usize;
        let barrier = Arc::new(Barrier::new(workers));
        let results: Vec<bool> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..workers)
                .map(|idx| {
                    let store = Arc::clone(&store);
                    let pairing = Arc::clone(&pairing);
                    let code = code.clone();
                    let barrier = Arc::clone(&barrier);
                    scope.spawn(move || {
                        let ip: IpAddr = format!("10.1.0.{}", idx + 1).parse().unwrap();
                        barrier.wait();
                        pairing.redeem_from(&store, &code, None, Some(ip)).is_ok()
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert_eq!(results.iter().filter(|ok| **ok).count(), 1, "exactly one racer may redeem a 6-digit code");
    }

    #[test]
    fn prioritize_endpoints_orders_by_selected_tailscale_mode() {
        use koko_protocol::TailscaleAccessMode;
        let sample = vec![
            "wss://7prox.tail910c92.ts.net:8443/ws".to_string(),
            "ws://7prox.tail910c92.ts.net:4173/ws".to_string(),
            "ws://100.121.238.68:4173/ws".to_string(),
            "ws://127.0.0.1:4173/ws".to_string(),
        ];
        assert_eq!(
            prioritize_endpoints(sample.clone(), TailscaleAccessMode::MagicDnsHttps),
            vec![
                "wss://7prox.tail910c92.ts.net:8443/ws",
                "ws://7prox.tail910c92.ts.net:4173/ws",
                "ws://100.121.238.68:4173/ws",
                "ws://127.0.0.1:4173/ws",
            ]
        );
        assert_eq!(
            prioritize_endpoints(sample.clone(), TailscaleAccessMode::MagicDnsWs),
            vec![
                "ws://7prox.tail910c92.ts.net:4173/ws",
                "wss://7prox.tail910c92.ts.net:8443/ws",
                "ws://100.121.238.68:4173/ws",
                "ws://127.0.0.1:4173/ws",
            ]
        );
        assert_eq!(
            prioritize_endpoints(sample, TailscaleAccessMode::TailscaleIpWs),
            vec![
                "ws://100.121.238.68:4173/ws",
                "ws://7prox.tail910c92.ts.net:4173/ws",
                "wss://7prox.tail910c92.ts.net:8443/ws",
                "ws://127.0.0.1:4173/ws",
            ]
        );
    }
}
