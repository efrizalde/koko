//! Who is signed in to each account, cached for five minutes and seeded from
//! the last known status on disk (#478).
//!
//! The cache is keyed by the account's environment digest, so editing an
//! account's folder or the provider environment invalidates it. A seeded
//! entry answers the first read after a restart at once while one background
//! refresh runs; concurrent readers of one account join that refresh instead
//! of each spawning a probe, and probe concurrency across accounts is capped.
//! One transient `Unknown` (a probe timeout) does not demote a signed-in
//! account: it stays signed in with a fresh checked-at time and no identity
//! label, and only a second confirming failure demotes it. When a probe
//! learns a new email or plan for a named account, it writes them back to the
//! account for instant rendering. Credentials are never stored.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use koko_protocol::methods::{AccountIdentity, AccountStatus};
use koko_protocol::{ProviderInstance, ProviderKind};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::state::AppState;

const FRESH: Duration = Duration::from_secs(5 * 60);
/// One provider probe never runs longer than this; a timeout is `Unknown`.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
/// Provider CLIs probed at the same time, across every account.
const MAX_CONCURRENT_PROBES: usize = 4;
/// A settings change that lands mid-refresh is coalesced for this long
/// before the single follow-up pass reads the new settings.
const FOLLOW_UP_DEBOUNCE: Duration = Duration::from_millis(250);

type Key = (ProviderKind, String);
type Probed = (AccountStatus, Option<AccountIdentity>);

/// One account's readiness as a surface should show it.
#[derive(Clone)]
pub struct Readiness {
    pub status: AccountStatus,
    pub identity: Option<AccountIdentity>,
    /// When the status was last checked, seeded entries included, so a
    /// surface can show how stale a seeded answer is.
    pub checked_at: Option<DateTime<Utc>>,
    /// The status is held from before a transient probe failure and the
    /// identity could not be confirmed: show no account label for it.
    pub identity_unconfirmed: bool,
}

impl Readiness {
    fn unknown() -> Self {
        Self { status: AccountStatus::Unknown, identity: None, checked_at: None, identity_unconfirmed: false }
    }
    fn probed(&self) -> Probed {
        (self.status, self.identity.clone())
    }
}

#[derive(Clone)]
struct Cached {
    digest: String,
    at: Instant,
    checked_at: DateTime<Utc>,
    probed: Probed,
    /// Consecutive `Unknown` probes; the first against a signed-in account
    /// is held, the second demotes it.
    unknown_streak: u8,
    identity_unconfirmed: bool,
    /// Loaded from disk and not yet refreshed in this run: answers at once
    /// while a background refresh runs.
    seeded: bool,
}

impl Cached {
    fn readiness(&self) -> Readiness {
        Readiness {
            status: self.probed.0,
            identity: self.probed.1.clone(),
            checked_at: Some(self.checked_at),
            identity_unconfirmed: self.identity_unconfirmed,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct SavedStatus {
    kind: ProviderKind,
    instance: String,
    digest: String,
    checked_at: DateTime<Utc>,
    status: AccountStatus,
    #[serde(default)]
    identity: Option<AccountIdentity>,
    #[serde(default)]
    unknown_streak: u8,
    #[serde(default)]
    identity_unconfirmed: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct SavedStatuses {
    #[serde(default)]
    accounts: Vec<SavedStatus>,
}

#[derive(Default)]
struct Inner {
    cache: HashMap<Key, Cached>,
    file: Option<PathBuf>,
    loaded: bool,
}

pub struct AccountIdentities {
    inner: Mutex<Inner>,
    /// One in-flight refresh per account; concurrent readers join it.
    flights: Mutex<HashMap<Key, Arc<tokio::sync::Mutex<()>>>>,
    /// Accounts with a background refresh already scheduled from a seed.
    refreshing: Mutex<HashSet<Key>>,
    gate: Arc<tokio::sync::Semaphore>,
}

impl Default for AccountIdentities {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
            flights: Mutex::new(HashMap::new()),
            refreshing: Mutex::new(HashSet::new()),
            gate: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_PROBES)),
        }
    }
}

/// Merge one probe result over what was known for the same settings. A
/// single `Unknown` against a signed-in account keeps it signed in, drops
/// the identity label the probe could not confirm, and counts toward the
/// second confirming failure that demotes it.
fn merge(previous: Option<&Cached>, probed: Probed) -> (Probed, u8, bool) {
    if probed.0 == AccountStatus::Unknown
        && let Some(previous) = previous
        && previous.probed.0 == AccountStatus::SignedIn
        && previous.unknown_streak == 0
    {
        return ((AccountStatus::SignedIn, None), 1, true);
    }
    let streak =
        if probed.0 == AccountStatus::Unknown { previous.map_or(1, |previous| previous.unknown_streak.saturating_add(1)) } else { 0 };
    (probed, streak, false)
}

impl AccountIdentities {
    /// A cache that seeds from, and persists to, `file`.
    pub fn with_disk(file: PathBuf) -> Self {
        Self { inner: Mutex::new(Inner { file: Some(file), ..Default::default() }), ..Default::default() }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        let mut inner = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !inner.loaded {
            inner.loaded = true;
            if let Some(file) = inner.file.clone() {
                match std::fs::read(&file) {
                    Ok(bytes) => match serde_json::from_slice::<SavedStatuses>(&bytes) {
                        Ok(saved) => {
                            let now = Instant::now();
                            for entry in saved.accounts {
                                let age = Utc::now().signed_duration_since(entry.checked_at).to_std().unwrap_or_default();
                                inner.cache.insert(
                                    (entry.kind, entry.instance),
                                    Cached {
                                        digest: entry.digest,
                                        at: now.checked_sub(age.min(FRESH + Duration::from_secs(1))).unwrap_or(now),
                                        checked_at: entry.checked_at,
                                        probed: (entry.status, entry.identity),
                                        unknown_streak: entry.unknown_streak,
                                        identity_unconfirmed: entry.identity_unconfirmed,
                                        seeded: true,
                                    },
                                );
                            }
                        }
                        Err(error) => {
                            tracing::warn!(%error, file = %file.display(), "ignoring an unreadable provider status cache")
                        }
                    },
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => tracing::warn!(%error, file = %file.display(), "could not read the provider status cache"),
                }
            }
        }
        inner
    }

    fn persist(&self) {
        let (file, saved) = {
            let inner = self.lock();
            let saved = SavedStatuses {
                accounts: inner
                    .cache
                    .iter()
                    .map(|((kind, instance), cached)| SavedStatus {
                        kind: *kind,
                        instance: instance.clone(),
                        digest: cached.digest.clone(),
                        checked_at: cached.checked_at,
                        status: cached.probed.0,
                        identity: cached.probed.1.clone(),
                        unknown_streak: cached.unknown_streak,
                        identity_unconfirmed: cached.identity_unconfirmed,
                    })
                    .collect(),
            };
            (inner.file.clone(), saved)
        };
        let Some(file) = file else { return };
        let write = move || {
            let result = (|| -> anyhow::Result<()> {
                if let Some(dir) = file.parent() {
                    std::fs::create_dir_all(dir)?;
                }
                let temporary = file.with_extension(format!("json.tmp-{}", uuid::Uuid::now_v7().simple()));
                std::fs::write(&temporary, serde_json::to_vec(&saved)?)?;
                std::fs::rename(&temporary, &file).inspect_err(|_| {
                    let _ = std::fs::remove_file(&temporary);
                })?;
                Ok(())
            })();
            if let Err(error) = result {
                tracing::warn!(%error, file = %file.display(), "could not save the provider status cache");
            }
        };
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle.spawn_blocking(write);
            }
            Err(_) => write(),
        }
    }

    pub fn invalidate(&self, instance: &ProviderInstance) {
        self.lock().cache.remove(&(instance.kind, instance.instance.clone()));
        self.persist();
    }

    /// Record a result learned elsewhere (a finished sign-in, a sign-out).
    pub fn remember(&self, instance: &ProviderInstance, digest: String, probed: Probed) {
        self.lock().cache.insert(
            (instance.kind, instance.instance.clone()),
            Cached {
                digest,
                at: Instant::now(),
                checked_at: Utc::now(),
                probed,
                unknown_streak: 0,
                identity_unconfirmed: false,
                seeded: false,
            },
        );
        self.persist();
    }

    /// The last known result without probing, whatever its age.
    #[cfg(test)]
    pub fn peek(&self, instance: &ProviderInstance) -> Option<Probed> {
        self.lock().cache.get(&(instance.kind, instance.instance.clone())).map(|cached| cached.probed.clone())
    }

    fn flight(&self, key: &Key) -> Arc<tokio::sync::Mutex<()>> {
        self.flights
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(key.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Probe an account (or answer from the cache), then write a changed
    /// email or plan back to the stored account.
    pub async fn probe(&self, state: &AppState, instance: &ProviderInstance, refresh: bool) -> Probed {
        self.probe_detailed(state, instance, refresh).await.probed()
    }

    /// [`AccountIdentities::probe`] with the checked-at time and whether the
    /// identity label is unconfirmed after a transient failure.
    pub async fn probe_detailed(&self, state: &AppState, instance: &ProviderInstance, refresh: bool) -> Readiness {
        let Ok(context) = crate::provider_accounts::context(state, instance) else {
            return Readiness::unknown();
        };
        let digest = context_digest(&context);
        let key = (instance.kind, instance.instance.clone());
        if instance.kind == ProviderKind::Acp
            && let Some(status) = crate::acp_agents::cached_identity(state, &instance.instance)
        {
            return Readiness { status, identity: None, checked_at: Some(Utc::now()), identity_unconfirmed: false };
        }
        if !refresh && let Some(cached) = self.lock().cache.get(&key).filter(|cached| cached.digest == digest).cloned() {
            if cached.at.elapsed() < FRESH {
                return cached.readiness();
            }
            if cached.seeded {
                // Cold start: the last known status answers now, one
                // background refresh replaces it.
                self.schedule_refresh(state, instance);
                return cached.readiness();
            }
        }
        let requested_at = Instant::now();
        let flight = self.flight(&key);
        let _joined = flight.lock().await;
        // A concurrent reader's refresh already answered for these settings
        // after this call began: join its result instead of probing again.
        if let Some(cached) = self.lock().cache.get(&key).filter(|cached| cached.digest == digest).cloned()
            && (cached.at >= requested_at || (!refresh && cached.at.elapsed() < FRESH))
        {
            return cached.readiness();
        }
        self.refresh_locked(state, instance, context, digest, refresh).await
    }

    fn schedule_refresh(&self, state: &AppState, instance: &ProviderInstance) {
        let key = (instance.kind, instance.instance.clone());
        if !self.refreshing.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(key.clone()) {
            return;
        }
        let state = state.clone();
        let instance = instance.clone();
        tokio::spawn(async move {
            state.account_identities.probe_detailed(&state, &instance, true).await;
            state.account_identities.refreshing.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&key);
        });
    }

    /// Probe once, holding the account's flight lock. Settings that change
    /// mid-probe schedule one debounced follow-up pass against the new
    /// settings, so the published snapshot never reflects stale settings;
    /// a change that cannot affect this account leaves the digest alone
    /// and never starts a probe.
    async fn refresh_locked(
        &self,
        state: &AppState,
        instance: &ProviderInstance,
        mut context: koko_drivers::ProbeContext,
        mut digest: String,
        force: bool,
    ) -> Readiness {
        loop {
            let probed = {
                let _permit = self.gate.acquire().await.expect("probe gate is never closed");
                let fut = async {
                    if instance.kind == ProviderKind::Acp {
                        crate::acp_agents::probe_identity(state, &instance.instance, &context, force).await
                    } else {
                        probe_context(instance.kind, &context).await
                    }
                };
                match tokio::time::timeout(PROBE_TIMEOUT, fut).await {
                    Ok(probed) => probed,
                    Err(_) => (AccountStatus::Unknown, None),
                }
            };
            match crate::provider_accounts::context(state, instance) {
                Ok(current) if context_digest(&current) != digest => {
                    tokio::time::sleep(FOLLOW_UP_DEBOUNCE).await;
                    let Ok(current) = crate::provider_accounts::context(state, instance) else {
                        return Readiness::unknown();
                    };
                    context = current;
                    digest = context_digest(&context);
                    continue;
                }
                Ok(_) => {}
                Err(_) => return Readiness::unknown(),
            }
            // Signed in again, and the person hasn't chosen yet whether to keep it: the account stays as it was.
            if state.account_logins.choice_pending(instance) {
                return Readiness { status: probed.0, identity: probed.1, checked_at: Some(Utc::now()), identity_unconfirmed: false };
            }
            let key = (instance.kind, instance.instance.clone());
            let cached = {
                let mut inner = self.lock();
                let previous = inner.cache.get(&key).filter(|cached| cached.digest == digest);
                let (probed, unknown_streak, identity_unconfirmed) = merge(previous, probed);
                let cached = Cached {
                    digest,
                    at: Instant::now(),
                    checked_at: Utc::now(),
                    probed,
                    unknown_streak,
                    identity_unconfirmed,
                    seeded: false,
                };
                inner.cache.insert(key, cached.clone());
                cached
            };
            self.persist();
            if cached.probed.0 == AccountStatus::SignedIn {
                // Seen working, by whatever route it was signed in (a shell login, the terminal sign-in, a borrow):
                // threads may use it again (#16).
                state.orchestrator.account_seen_signed_in(instance);
            }
            if !cached.identity_unconfirmed {
                write_back(state, instance, &cached.probed.1);
            }
            return cached.readiness();
        }
    }
}

/// Probe with a ready context. Cursor needs its SDK installed first.
pub async fn probe_context(kind: ProviderKind, context: &koko_drivers::ProbeContext) -> Probed {
    let mut context = context.clone();
    if kind == ProviderKind::Cursor {
        // The provider binary setting is reserved for old ACP sessions.
        context.binary = None;
        if !koko_drivers::cursor::installed(&context) {
            return (AccountStatus::Unknown, None);
        }
    }
    koko_drivers::account_auth::identity(kind, &context).await
}

pub fn digest(env: &std::collections::BTreeMap<String, String>) -> String {
    let bytes = Sha256::digest(serde_json::to_vec(env).unwrap_or_default());
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Everything about the settings that can change this account's probe: its
/// environment and the binary it runs. Other settings never move it.
pub fn context_digest(context: &koko_drivers::ProbeContext) -> String {
    let binary = context.binary.as_ref().map(|binary| binary.to_string_lossy().into_owned());
    digest(&std::collections::BTreeMap::from([
        ("env".to_string(), digest(&context.env)),
        ("binary".to_string(), binary.unwrap_or_default()),
    ]))
}

fn write_back(state: &AppState, instance: &ProviderInstance, identity: &Option<AccountIdentity>) {
    let Some(identity) = identity else { return };
    if instance.instance == "default" {
        // The terminal login merges into the shared account with its email; a newly learned email can
        // make it this machine's login for the shared default, so the settings are mapped again.
        if identity.email.is_some()
            && crate::accounts_shared::remember_terminal_email(&state.store, instance.kind, identity.email.as_deref())
            && let Err(error) = state.settings.update(|current| Some((current.clone(), ())))
        {
            tracing::debug!(%error, "could not map the shared accounts after a terminal login changed");
        }
        return;
    }
    if identity.email.is_none() && identity.plan.is_none() {
        return;
    }
    // Only this account's email and plan, against the settings as saved at the write: several probes run at
    // once, and none may undo another writer's change (#378).
    let saved = state.settings.update(|current| {
        let account = current.providers.get(&instance.kind)?.accounts.get(&instance.instance)?;
        let email = identity.email.clone().or_else(|| account.email.clone());
        let plan = identity.plan.clone().or_else(|| account.plan.clone());
        if account.email == email && account.plan == plan {
            return None;
        }
        let mut next = current.clone();
        let account = next.providers.get_mut(&instance.kind)?.accounts.get_mut(&instance.instance)?;
        account.email = email;
        account.plan = plan;
        Some((next, ()))
    });
    if let Err(error) = saved {
        tracing::debug!(%error, "could not save an account's identity");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signed_in() -> Cached {
        Cached {
            digest: "d".into(),
            at: Instant::now(),
            checked_at: Utc::now(),
            probed: (
                AccountStatus::SignedIn,
                Some(AccountIdentity { email: Some("work@example.com".into()), plan: Some("Max".into()), organization: None }),
            ),
            unknown_streak: 0,
            identity_unconfirmed: false,
            seeded: false,
        }
    }

    #[test]
    fn digest_changes_with_the_environment() {
        let mut env = std::collections::BTreeMap::new();
        let empty = digest(&env);
        env.insert("CLAUDE_CONFIG_DIR".into(), "/a".into());
        let a = digest(&env);
        env.insert("CLAUDE_CONFIG_DIR".into(), "/b".into());
        assert_ne!(empty, a);
        assert_ne!(a, digest(&env));
    }

    #[test]
    fn remembered_results_can_be_peeked_and_invalidated() {
        let identities = AccountIdentities::default();
        let instance = ProviderInstance { kind: ProviderKind::Codex, instance: "work".into() };
        assert!(identities.peek(&instance).is_none());
        identities.remember(&instance, "d".into(), (AccountStatus::SignedOut, None));
        assert_eq!(identities.peek(&instance).unwrap().0, AccountStatus::SignedOut);
        identities.invalidate(&instance);
        assert!(identities.peek(&instance).is_none());
    }

    #[test]
    fn one_transient_unknown_keeps_a_signed_in_account_without_its_label() {
        let previous = signed_in();
        let (probed, streak, unconfirmed) = merge(Some(&previous), (AccountStatus::Unknown, None));
        assert_eq!(probed, (AccountStatus::SignedIn, None), "usable, with the account label dropped");
        assert_eq!((streak, unconfirmed), (1, true));
        // A second confirming failure demotes it.
        let held = Cached { probed, unknown_streak: streak, identity_unconfirmed: unconfirmed, ..signed_in() };
        let (probed, streak, unconfirmed) = merge(Some(&held), (AccountStatus::Unknown, None));
        assert_eq!(probed, (AccountStatus::Unknown, None));
        assert_eq!((streak, unconfirmed), (2, false));
    }

    #[test]
    fn a_definitive_result_demotes_at_once_and_a_recovery_clears_the_streak() {
        let previous = signed_in();
        let (probed, streak, _) = merge(Some(&previous), (AccountStatus::SignedOut, None));
        assert_eq!(probed.0, AccountStatus::SignedOut);
        assert_eq!(streak, 0);
        let held = Cached { unknown_streak: 1, identity_unconfirmed: true, ..signed_in() };
        let identity = Some(AccountIdentity { email: Some("work@example.com".into()), ..Default::default() });
        let (probed, streak, unconfirmed) = merge(Some(&held), (AccountStatus::SignedIn, identity.clone()));
        assert_eq!(probed, (AccountStatus::SignedIn, identity));
        assert_eq!((streak, unconfirmed), (0, false));
        // Unknown with nothing signed in before stays unknown.
        assert_eq!(merge(None, (AccountStatus::Unknown, None)).0.0, AccountStatus::Unknown);
    }

    #[test]
    fn last_known_status_seeds_a_fresh_cache_from_disk() {
        let dir = crate::network::testutil::TempDir::new("provider-status-seed");
        let file = dir.path().join("cache").join("provider-account-status.json");
        let instance = ProviderInstance { kind: ProviderKind::Codex, instance: "work".into() };
        let first = AccountIdentities::with_disk(file.clone());
        first.remember(
            &instance,
            "d".into(),
            (AccountStatus::SignedIn, Some(AccountIdentity { email: Some("work@example.com".into()), ..Default::default() })),
        );
        // Persisting is synchronous outside a runtime, so a new cache (a
        // restart) seeds from it before any probe runs.
        let second = AccountIdentities::with_disk(file);
        let seeded = second.lock().cache.get(&(ProviderKind::Codex, "work".to_string())).cloned().expect("seeded");
        assert!(seeded.seeded);
        assert_eq!(seeded.probed.0, AccountStatus::SignedIn);
        assert_eq!(seeded.probed.1.and_then(|identity| identity.email).as_deref(), Some("work@example.com"));
    }
}
