//! Pooled usage across machines (`usage.limits` / `usage.summary` with
//! `pooled: true`, and `peer.usage.snapshot`).
//!
//! This daemon aggregates: it asks every reachable peer for its usage
//! snapshot, keeps the last snapshot of machines it cannot reach (named
//! stale in the answer), pools limit entries by account key, and sums
//! recorded turns. Pricing and model mapping come from this machine's
//! settings and apply to every machine's rows, so a price set here prices
//! the pooled totals.

use std::collections::BTreeMap;
use std::time::Duration;

use anyhow::{Result, anyhow};
use chrono::Utc;
use koko_protocol::methods::{
    MachineUsageStatus, Method, PeerUsageSnapshot, PeerUsageSnapshotParams, QuotaSourceInput, QuotaSourceView, QuotaSourcesResult,
    ResetCreditRedeemParams, ResetCreditRedeemResult, UsageLimitsParams, UsageLimitsResult, UsageSummaryParams, UsageSummaryResult,
};
use koko_protocol::{ProviderInstance, ProviderKind, Settings};
use serde_json::json;

use super::Orchestrator;
use crate::quota_forecast::{MeasuredCapacity, forecast};
use crate::usage::{StoredQuotaSource, UsageMonitor};
use crate::usage_pool::{MachineLimits, pool_limits, retain_cached_since, summarize_in};

/// Longest a pooled answer waits for one peer's snapshot.
const PEER_WAIT: Duration = Duration::from_secs(5);

impl Orchestrator {
    fn self_machine(&self) -> (String, String) {
        match self.remote_hub() {
            Some(hub) => (hub.self_id(), hub.self_name()),
            None => ("this-machine".into(), "this machine".into()),
        }
    }

    /// Stamp this machine's identity and account keys onto a local limits
    /// answer, so it can pool with peers' answers.
    fn enrich_local_limits(&self, result: &mut UsageLimitsResult) {
        let (machine_id, machine_name) = self.self_machine();
        let settings = self.inner.settings.get();
        let terminal = crate::accounts_shared::terminal_emails(Some(&self.inner.store));
        let key_for = |kind: ProviderKind, instance: Option<&str>| -> Option<String> {
            let raw = settings.providers.get(&kind).cloned().unwrap_or_default();
            let instance = instance.map(str::to_string).unwrap_or_else(|| crate::provider_accounts::resolve(&raw, None, None));
            crate::accounts_shared::key_of_instance(&settings, &terminal, kind, &instance)
        };
        for entry in result.providers.iter_mut().chain(result.accounts.iter_mut()) {
            entry.account_key = key_for(entry.provider, entry.instance.as_deref());
            entry.machine_id = Some(machine_id.clone());
            entry.machine_name = Some(machine_name.clone());
        }
    }

    /// This machine's usage picture for a pooling peer.
    pub async fn peer_usage_snapshot(&self, params: PeerUsageSnapshotParams) -> Result<PeerUsageSnapshot> {
        let (machine_id, machine_name) = self.self_machine();
        let mut limits = self
            .usage()
            .limits(UsageLimitsParams {
                cached: true,
                all_accounts: true,
                untracked_providers: params.untracked_providers.clone(),
                ..Default::default()
            })
            .await;
        self.enrich_local_limits(&mut limits);
        let (mut detailed, unreadable_turns) = self.inner.store.usage_detail_counted(params.since)?;
        detailed.retain(|row| !params.untracked_providers.contains(&row.provider));
        Ok(PeerUsageSnapshot { machine_id, machine_name, limits, detailed, unreadable_turns })
    }

    /// Fetch one peer's snapshot, or fall back to its kept snapshot.
    async fn peer_snapshot(
        &self,
        target_id: &str,
        target_name: &str,
        online: bool,
        excluded: &std::collections::BTreeSet<ProviderKind>,
        since: Option<chrono::DateTime<Utc>>,
    ) -> Option<(MachineUsageStatus, PeerUsageSnapshot)> {
        let monitor: &UsageMonitor = self.usage();
        if online && let Some(hub) = self.remote_hub() {
            // An older machine can't read a request that names a newer kind; the pooled answer leaves it out anyway.
            let untracked_providers = excluded.iter().copied().filter(|kind| kind.older_peers_read()).collect();
            let params = serde_json::to_value(PeerUsageSnapshotParams { since, untracked_providers }).unwrap_or_else(|_| json!({}));
            let answer =
                tokio::time::timeout(PEER_WAIT, hub.call(target_id, koko_protocol::methods::PeerUsageSnapshotMethod::NAME, params)).await;
            if let Ok(Ok(value)) = answer
                && let Ok(snapshot) = serde_json::from_value::<PeerUsageSnapshot>(value)
            {
                monitor.note_peer_snapshot(target_id, snapshot.clone());
                let status = MachineUsageStatus {
                    machine_id: target_id.into(),
                    name: snapshot.machine_name.clone(),
                    reachable: true,
                    updated_at: Some(Utc::now()),
                    stale: false,
                    unreadable_turns: snapshot.unreadable_turns,
                };
                return Some((status, snapshot));
            }
        }
        let mut cached = monitor.peer_snapshot(target_id)?;
        if let Some(since) = since {
            retain_cached_since(&mut cached.snapshot.detailed, since);
        }
        let status = MachineUsageStatus {
            machine_id: target_id.into(),
            name: if cached.machine_name.is_empty() { target_name.into() } else { cached.machine_name.clone() },
            reachable: false,
            updated_at: Some(cached.at),
            stale: true,
            unreadable_turns: cached.snapshot.unreadable_turns,
        };
        Some((status, cached.snapshot))
    }

    /// Every machine's snapshot: this one first, then peers (fresh when
    /// reachable, kept-and-stale when not).
    async fn all_snapshots(
        &self,
        excluded: &std::collections::BTreeSet<ProviderKind>,
        since: Option<chrono::DateTime<Utc>>,
    ) -> Vec<(MachineUsageStatus, PeerUsageSnapshot)> {
        let local = self.peer_usage_snapshot(PeerUsageSnapshotParams { since, untracked_providers: excluded.clone() }).await.ok();
        let mut out = Vec::new();
        if let Some(snapshot) = local {
            out.push((
                MachineUsageStatus {
                    machine_id: snapshot.machine_id.clone(),
                    name: snapshot.machine_name.clone(),
                    reachable: true,
                    updated_at: Some(Utc::now()),
                    stale: false,
                    unreadable_turns: snapshot.unreadable_turns,
                },
                snapshot,
            ));
        }
        let Some(hub) = self.remote_hub() else { return out };
        let asks = hub.targets().into_iter().map(|target| {
            let name = target.name.clone();
            let id = target.id.clone();
            let online = target.online && !target.paused;
            async move { self.peer_snapshot(&id, &name, online, excluded, since).await }
        });
        out.extend(futures::future::join_all(asks).await.into_iter().flatten());
        out
    }

    /// `usage.limits`, pooled when asked, with the quota forecast across
    /// accounts attached.
    pub async fn usage_limits(&self, params: UsageLimitsParams) -> UsageLimitsResult {
        let mut result = if params.pooled {
            let mut excluded = self.inner.settings.get().usage.untracked_providers;
            excluded.extend(params.untracked_providers);
            let snapshots = self.all_snapshots(&excluded, None).await;
            let sources: Vec<MachineLimits> =
                snapshots.into_iter().map(|(status, snapshot)| MachineLimits { status, result: snapshot.limits }).collect();
            let mut pooled = pool_limits(sources);
            pooled.quota_sources = self.usage().quota_status();
            pooled.exclude_providers(&excluded);
            pooled
        } else {
            let mut result = self.usage().limits(params).await;
            self.enrich_local_limits(&mut result);
            result
        };
        self.attach_forecast(&mut result);
        result
    }

    /// Pool the answer's accounts and forecast their recovery. Accounts of a
    /// provider turned off on this machine count as paused. No capacity is
    /// measured yet, so every pool weights by plan estimates and says so.
    fn attach_forecast(&self, result: &mut UsageLimitsResult) {
        let paused = self.inner.settings.get().disabled_providers;
        result.forecast = forecast(result, &paused, &MeasuredCapacity::new(), Utc::now().timestamp());
    }

    /// `usage.summary`, priced and mapped; pooled across machines when asked.
    pub async fn usage_summary(&self, params: UsageSummaryParams) -> Result<UsageSummaryResult> {
        let pricing = self.inner.settings.get().usage;
        if !params.pooled {
            let (detail, unreadable_turns) = self.inner.store.usage_detail_counted(params.since)?;
            let (rows, total) = summarize_in(&detail, &pricing, &params);
            return Ok(UsageSummaryResult { rows, total, unreadable_turns, machines: Vec::new() });
        }
        let snapshots = self.all_snapshots(&Default::default(), params.since).await;
        let mut detail = Vec::new();
        let mut machines = Vec::new();
        let mut unreadable_turns = 0u64;
        for (status, snapshot) in snapshots {
            unreadable_turns = unreadable_turns.saturating_add(snapshot.unreadable_turns);
            detail.extend(snapshot.detailed);
            machines.push(status);
        }
        let (rows, total) = summarize_in(&detail, &pricing, &params);
        Ok(UsageSummaryResult { rows, total, unreadable_turns, machines })
    }

    // ---- HTTP quota sources ----

    fn quota_sources_result(&self) -> QuotaSourcesResult {
        let sources = self
            .usage()
            .quota_sources()
            .into_iter()
            .map(|source| QuotaSourceView {
                id: source.id,
                name: source.name,
                url: source.url,
                provider: source.provider,
                instance: source.instance,
                has_bearer: source.bearer.is_some(),
            })
            .collect();
        QuotaSourcesResult { sources, status: self.usage().quota_status() }
    }

    pub fn quota_sources_get(&self) -> QuotaSourcesResult {
        self.quota_sources_result()
    }

    pub async fn quota_sources_set(&self, inputs: Vec<QuotaSourceInput>) -> Result<QuotaSourcesResult> {
        if inputs.len() > 16 {
            return Err(anyhow!("at most 16 quota sources"));
        }
        let existing: BTreeMap<String, StoredQuotaSource> =
            self.usage().quota_sources().into_iter().map(|source| (source.id.clone(), source)).collect();
        let mut sources = Vec::new();
        for input in inputs {
            let name = input.name.trim().to_string();
            if name.is_empty() || name.len() > 64 {
                return Err(anyhow!("a quota source needs a name of at most 64 characters"));
            }
            let url = reqwest::Url::parse(input.url.trim()).map_err(|error| anyhow!("\"{name}\" has an invalid URL: {error}"))?;
            if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
                return Err(anyhow!("\"{name}\" must use an http or https URL without embedded credentials"));
            }
            let id = input.id.clone().unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
            let bearer = match input.bearer {
                Some(bearer) if bearer.is_empty() => None,
                Some(bearer) => Some(bearer),
                None => existing.get(&id).and_then(|source| source.bearer.clone()),
            };
            sources.push(StoredQuotaSource {
                id,
                name,
                url: input.url.trim().to_string(),
                provider: input.provider,
                instance: input.instance,
                bearer,
            });
        }
        self.usage().set_quota_sources(&sources).map_err(|error| anyhow!(error))?;
        self.usage().refresh_quota_sources(true).await;
        Ok(self.quota_sources_result())
    }

    // ---- reset credits ----

    /// Spend one banked reset credit. Refuses without explicit
    /// confirmation; a provider that cannot redeem answers in its own
    /// words, which are returned verbatim.
    pub async fn redeem_reset_credit(&self, params: ResetCreditRedeemParams) -> Result<ResetCreditRedeemResult> {
        if !params.confirm {
            return Err(anyhow!(
                "Using a reset credit needs confirmation naming the account and window ({} · {}).",
                self.account_label(&params.provider),
                params.window
            ));
        }
        let limits = self.usage_limits(UsageLimitsParams { cached: true, all_accounts: true, pooled: true, ..Default::default() }).await;
        let entry = limits
            .accounts
            .iter()
            .chain(limits.providers.iter())
            .find(|entry| {
                entry.provider == params.provider.kind
                    && (entry.instance.as_deref().unwrap_or("default") == params.provider.instance
                        || entry.account_key.as_deref() == self.account_key_of(&params.provider).as_deref())
            })
            .ok_or_else(|| anyhow!("{} has no reported limits to reset.", self.account_label(&params.provider)))?;
        let credits = entry
            .reset_credits
            .as_ref()
            .ok_or_else(|| anyhow!("{} reports no banked reset credits.", self.account_label(&params.provider)))?;
        if credits.available == 0 {
            return Err(anyhow!("{} has no reset credits left.", self.account_label(&params.provider)));
        }
        if !credits.redeemable {
            return Err(anyhow!(
                "{} reports {} banked reset credit(s), but does not offer redemption through Koko yet.",
                params.provider.kind.display_name(),
                credits.available
            ));
        }
        Err(anyhow!("{} did not answer the reset request.", params.provider.kind.display_name()))
    }

    fn account_key_of(&self, provider: &ProviderInstance) -> Option<String> {
        let settings: Settings = self.inner.settings.get();
        let terminal = crate::accounts_shared::terminal_emails(Some(&self.inner.store));
        crate::accounts_shared::key_of_instance(&settings, &terminal, provider.kind, &provider.instance)
    }
}
