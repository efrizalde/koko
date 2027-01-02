//! Quota pools and recovery forecasts across accounts.
//!
//! Each account reports its plan windows as a share used. This module pools
//! comparable windows across accounts, weights them by capacity, and
//! forecasts when capacity returns. The daemon computes it once so desktop
//! and mobile show the same numbers.
//!
//! The rules that keep the pooled numbers honest:
//!
//! - Windows pool only when provider, window length, and window name all
//!   match. A window with no length never pools, because its shape is
//!   unknown. Model-scoped windows have their own names, so they pool apart.
//! - One account counts once: the same account key (or, without one, the
//!   same provider instance on the same machine) keeps its freshest reading.
//! - Accounts that are paused (their provider is turned off), signed out, or
//!   whose window reading has passed its reset never count.
//! - Capacity is measured when known. A pool weights by measured capacity
//!   only when every member has it; otherwise every member weights by its
//!   estimate (the multiple in the plan name, else an equal share) and the
//!   pool is marked estimated. Measured and estimated units never mix.
//! - Forecasts assume nothing else is spent. They are levels, never
//!   spendable totals.
//! - Each provider's headline is its cycle pool with the most left. When a
//!   provider reports all-models cycles only those compete, because they
//!   bound every model. Model-scoped pools show as their own view only when
//!   their readings differ from the all-models ones.

use std::collections::{BTreeMap, BTreeSet};

use koko_protocol::ProviderKind;
use koko_protocol::methods::{
    LimitsStale, ProviderLimits, QuotaCapacity, QuotaForecast, QuotaHeadline, QuotaPool, QuotaPoolMember, QuotaUnlock, RecoveryWave,
    UsageLimitsResult, UseBeforeReset,
};

/// Windows this long or shorter are session windows; longer ones are cycles.
pub const SHORT_WINDOW_MINUTES: u64 = 6 * 60;
/// Resets within this many seconds of a wave's first reset join that wave.
pub const WAVE_SECONDS: i64 = 30 * 60;
/// The use-before-reset hint: cycles longer than a day...
pub const HINT_MIN_WINDOW_MINUTES: u64 = 24 * 60;
/// ...that reset within this many seconds...
pub const HINT_HORIZON_SECONDS: i64 = 24 * 60 * 60;
/// ...with at least this many points projected unused...
pub const HINT_MIN_UNUSED: f64 = 10.0;
/// ...name at most this many windows.
pub const HINT_LIMIT: usize = 3;
/// A share used at or above this is exhausted.
const EXHAUSTED_PERCENT: f64 = 99.5;
/// Pace projections skip the first part of a window, where one turn swings them.
const MIN_ELAPSED: f64 = 0.05;
/// Model-scoped readings this many points or more from the all-models
/// reading count as different.
const SPLIT_POINTS: f64 = 1.0;
const WEEK_MINUTES: u64 = 7 * 24 * 60;

/// Measured capacity per account identity and window key, in any one unit
/// (tokens). Only compared within a pool, never shown.
pub type MeasuredCapacity = BTreeMap<(String, String), f64>;

/// The key that identifies a window across accounts of one provider.
pub fn window_key(name: &str, window_minutes: u64) -> String {
    format!("{window_minutes}:{}", name.trim().to_lowercase())
}

/// The model or model group a window covers, from the names each driver
/// gives: Claude Code's "Opus this week", Antigravity's "Gemini · Weekly",
/// and Cursor's "Auto + Composer" and "API" meters beside "Overall".
pub fn model_scope(provider: ProviderKind, name: &str) -> Option<String> {
    let name = name.trim();
    let scope = match provider {
        ProviderKind::ClaudeCode => {
            const SUFFIX: &str = " this week";
            let cut = name.len().checked_sub(SUFFIX.len())?;
            name.get(cut..)
                .filter(|tail| tail.eq_ignore_ascii_case(SUFFIX))
                .and_then(|_| name.get(..cut))
                .map(|model| model.trim().to_string())
        }
        ProviderKind::Antigravity => name.split_once(" · ").map(|(family, _)| family.trim().to_string()),
        ProviderKind::Cursor => matches!(name, "Auto + Composer" | "API").then(|| name.to_string()),
        _ => None,
    };
    scope.filter(|scope| !scope.is_empty())
}

/// A window's length. Claude Code reports its model-scoped weekly rows
/// without one (so they don't replace the all-models week in the usage
/// cache); they are weekly, so they forecast as a week.
fn window_length(provider: ProviderKind, name: &str, window_minutes: Option<u64>) -> Option<u64> {
    window_minutes
        .or_else(|| (provider == ProviderKind::ClaudeCode && model_scope(provider, name).is_some()).then_some(WEEK_MINUTES))
        .filter(|minutes| *minutes > 0)
}

/// The identity an account counts under: its account key when known, else
/// its provider instance on its machine.
pub fn identity(entry: &ProviderLimits) -> String {
    // A blank saved key names no account, so it must not make every such
    // entry the same account. Fall back to the instance on its machine.
    if let Some(key) = entry.account_key.as_deref().map(str::trim).filter(|key| !key.is_empty()) {
        return key.to_string();
    }
    let instance = entry.instance.as_deref().map(str::trim).filter(|instance| !instance.is_empty()).unwrap_or("default");
    format!("{}:{}@{}", entry.provider.as_str(), instance, entry.machine_id.as_deref().map(str::trim).unwrap_or(""))
}

/// The capacity multiple stated in a plan name: "Max 20x" is 20.
pub fn plan_multiple(plan: Option<&str>) -> Option<f64> {
    let plan = plan?.to_lowercase();
    plan.split(|c: char| !c.is_ascii_alphanumeric() && c != '.')
        .filter_map(|word| word.strip_suffix('x'))
        .filter_map(|number| number.parse::<f64>().ok())
        .find(|multiple| multiple.is_finite() && *multiple >= 1.0 && *multiple <= 1000.0)
}

/// The account entries worth forecasting: per-account entries, plus the
/// provider entry for a provider with no per-account entry, deduplicated by
/// identity (freshest wins) and filtered to eligible accounts.
fn eligible_entries(result: &UsageLimitsResult, paused: &BTreeSet<ProviderKind>) -> Vec<ProviderLimits> {
    let with_accounts: BTreeSet<ProviderKind> =
        result.accounts.iter().filter(|entry| !entry.limits.is_empty()).map(|entry| entry.provider).collect();
    let candidates = result
        .accounts
        .iter()
        .filter(|entry| !entry.limits.is_empty())
        .chain(result.providers.iter().filter(|entry| !with_accounts.contains(&entry.provider)));
    let mut by_identity: BTreeMap<String, ProviderLimits> = BTreeMap::new();
    for entry in candidates {
        if paused.contains(&entry.provider) || matches!(entry.stale, Some(LimitsStale::SignedOut)) {
            continue;
        }
        let id = identity(entry);
        match by_identity.get(&id) {
            Some(kept) if kept.updated_at >= entry.updated_at => {}
            _ => {
                by_identity.insert(id, entry.clone());
            }
        }
    }
    by_identity.into_values().collect()
}

struct Member {
    identity: String,
    member: QuotaPoolMember,
    measured: Option<f64>,
    estimate: f64,
}

/// The pooled share left, weighted by each member's capacity weight.
fn level(members: &[(f64, f64)]) -> f64 {
    let total: f64 = members.iter().map(|(weight, _)| weight).sum();
    if total <= 0.0 {
        return 0.0;
    }
    let left: f64 = members.iter().map(|(weight, remaining)| weight * remaining).sum();
    round1(left / total)
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn clamp_used(used: f64) -> f64 {
    if used.is_finite() { used.clamp(0.0, 100.0) } else { 0.0 }
}

/// Pool comparable windows, forecast their recovery, and find allowance
/// about to go unused. `now` is Unix seconds.
pub fn forecast(
    result: &UsageLimitsResult,
    paused: &BTreeSet<ProviderKind>,
    measured: &MeasuredCapacity,
    now: i64,
) -> Option<QuotaForecast> {
    let entries = eligible_entries(result, paused);
    let mut groups: BTreeMap<(ProviderKind, String), (String, u64, Vec<Member>)> = BTreeMap::new();
    let mut hints: Vec<UseBeforeReset> = Vec::new();
    for entry in &entries {
        let id = identity(entry);
        let estimate = plan_multiple(entry.plan.as_deref());
        for limit in &entry.limits {
            let Some(minutes) = window_length(entry.provider, &limit.name, limit.window_minutes) else { continue };
            // A reading past its reset describes a window that is over.
            if limit.resets_at.is_some_and(|reset| reset <= now) {
                continue;
            }
            let used = clamp_used(limit.used_percent);
            let key = window_key(&limit.name, minutes);
            let measured = measured.get(&(id.clone(), key.clone())).copied().filter(|value| value.is_finite() && *value > 0.0);
            let capacity = match (measured, estimate) {
                (Some(_), _) => QuotaCapacity::Measured,
                (None, Some(_)) => QuotaCapacity::Plan,
                (None, None) => QuotaCapacity::Assumed,
            };
            let member = QuotaPoolMember {
                instance: entry.instance.clone(),
                account_key: entry.account_key.clone(),
                machine_name: entry.machine_name.clone(),
                used_percent: used,
                resets_at: limit.resets_at,
                share: 0.0,
                capacity,
                exhausted: used >= EXHAUSTED_PERCENT,
            };
            groups.entry((entry.provider, key)).or_insert_with(|| (limit.name.clone(), minutes, Vec::new())).2.push(Member {
                identity: id.clone(),
                member,
                measured,
                estimate: estimate.unwrap_or(1.0),
            });
            if let Some(hint) = use_before_reset(entry, &limit.name, minutes, used, limit.resets_at, now) {
                hints.push(hint);
            }
        }
    }
    let mut pools: Vec<QuotaPool> = groups
        .into_iter()
        .map(|((provider, _), (window, window_minutes, members))| pool(provider, window, window_minutes, members, now))
        .collect();
    add_unlocks(&mut pools);
    let headlines = headlines(&pools);
    let split_views = split_views(&pools);
    hints.sort_by(|a, b| (a.resets_at, a.provider.as_str(), &a.window).cmp(&(b.resets_at, b.provider.as_str(), &b.window)));
    hints.truncate(HINT_LIMIT);
    if pools.is_empty() && hints.is_empty() {
        return None;
    }
    Some(QuotaForecast { pools, use_before_reset: hints, headlines, split_views })
}

/// Per provider, the cycle pool with the most left. All-models cycles bound
/// every model, so model-scoped cycles compete only when a provider reports
/// no all-models cycle.
fn headlines(pools: &[QuotaPool]) -> Vec<QuotaHeadline> {
    let mut by_provider: BTreeMap<ProviderKind, Vec<&QuotaPool>> = BTreeMap::new();
    for pool in pools.iter().filter(|pool| !pool.short) {
        by_provider.entry(pool.provider).or_default().push(pool);
    }
    by_provider
        .into_iter()
        .filter_map(|(provider, cycles)| {
            let all_models: Vec<&QuotaPool> = cycles.iter().copied().filter(|pool| pool.scope.is_none()).collect();
            let candidates = if all_models.is_empty() { cycles } else { all_models };
            let best = candidates.iter().copied().max_by(|a, b| {
                a.remaining_percent
                    .total_cmp(&b.remaining_percent)
                    .then(a.members.len().cmp(&b.members.len()))
                    // On a tie, the name that sorts first wins.
                    .then_with(|| b.window.cmp(&a.window))
            })?;
            Some(QuotaHeadline {
                provider,
                window: best.window.clone(),
                window_minutes: best.window_minutes,
                scope: best.scope.clone(),
                remaining_percent: best.remaining_percent,
                estimated: best.estimated,
                accounts: best.members.len() as u32,
                pools_compared: candidates.len() as u32,
                waves: best.waves.clone(),
            })
        })
        .collect()
}

/// Providers with both kinds of reading where a model-scoped pool differs
/// from the all-models pool of the same length (or, with none that long,
/// from the provider's longest all-models pool).
fn split_views(pools: &[QuotaPool]) -> Vec<ProviderKind> {
    let mut out: BTreeSet<ProviderKind> = BTreeSet::new();
    for scoped in pools.iter().filter(|pool| pool.scope.is_some()) {
        let all_models: Vec<&QuotaPool> = pools.iter().filter(|pool| pool.provider == scoped.provider && pool.scope.is_none()).collect();
        let reference = all_models
            .iter()
            .find(|pool| pool.window_minutes == scoped.window_minutes)
            .or_else(|| all_models.iter().max_by_key(|pool| pool.window_minutes));
        if let Some(reference) = reference
            && (reference.remaining_percent - scoped.remaining_percent).abs() >= SPLIT_POINTS
        {
            out.insert(scoped.provider);
        }
    }
    out.into_iter().collect()
}

fn pool(provider: ProviderKind, window: String, window_minutes: u64, members: Vec<Member>, now: i64) -> QuotaPool {
    let all_measured = members.iter().all(|member| member.measured.is_some());
    let weights: Vec<f64> =
        members.iter().map(|member| if all_measured { member.measured.unwrap_or(0.0) } else { member.estimate }).collect();
    let total: f64 = weights.iter().sum();
    let mut members: Vec<(String, QuotaPoolMember, f64)> = members
        .into_iter()
        .zip(weights)
        .map(|(member, weight)| {
            let mut out = member.member;
            out.share = if total > 0.0 { (weight / total * 1000.0).round() / 1000.0 } else { 0.0 };
            (member.identity, out, weight)
        })
        .collect();
    members.sort_by(|a, b| a.0.cmp(&b.0));
    let short = window_minutes <= SHORT_WINDOW_MINUTES;
    let now_levels: Vec<(f64, f64)> = members.iter().map(|(_, member, weight)| (*weight, 100.0 - member.used_percent)).collect();
    let remaining_percent = level(&now_levels);
    let limited = members.iter().any(|(_, member, _)| member.exhausted);
    let waves = if short && !limited { Vec::new() } else { waves(&members, now) };
    QuotaPool {
        provider,
        scope: model_scope(provider, &window),
        window,
        window_minutes,
        short,
        remaining_percent,
        estimated: !all_measured,
        members: members.into_iter().map(|(_, member, _)| member).collect(),
        waves,
        unlock: None,
    }
}

/// Group members' resets into waves and give the pool's level on either
/// side of each, assuming nothing else is spent before then.
fn waves(members: &[(String, QuotaPoolMember, f64)], now: i64) -> Vec<RecoveryWave> {
    let mut order: Vec<usize> = (0..members.len())
        .filter(|&index| members[index].1.resets_at.is_some_and(|reset| reset > now) && members[index].1.used_percent > 0.0)
        .collect();
    order.sort_by_key(|&index| (members[index].1.resets_at, members[index].0.clone()));
    let mut remaining: Vec<(f64, f64)> = members.iter().map(|(_, member, weight)| (*weight, 100.0 - member.used_percent)).collect();
    let mut out = Vec::new();
    let mut cursor = 0;
    while cursor < order.len() {
        let start = members[order[cursor]].1.resets_at.unwrap_or(now);
        let mut wave = Vec::new();
        while cursor < order.len() && members[order[cursor]].1.resets_at.unwrap_or(now) - start <= WAVE_SECONDS {
            wave.push(order[cursor]);
            cursor += 1;
        }
        let before = level(&remaining);
        for &index in &wave {
            remaining[index].1 = 100.0;
        }
        let after = level(&remaining);
        let accounts = wave
            .iter()
            .map(|&index| {
                let member = &members[index].1;
                member.account_key.clone().or_else(|| member.instance.clone()).unwrap_or_else(|| "default".into())
            })
            .collect();
        out.push(RecoveryWave { at: start, accounts, remaining_before: before, remaining_after: after });
    }
    out
}

/// A short pool that is fully exhausted while the provider's cycle windows
/// still have room gets the countdown to its first reset and the level it
/// recovers to, instead of reading as a flat zero.
fn add_unlocks(pools: &mut [QuotaPool]) {
    let mut cycles: BTreeMap<ProviderKind, (String, f64)> = BTreeMap::new();
    for pool in pools.iter().filter(|pool| !pool.short) {
        let tightest = cycles.entry(pool.provider).or_insert_with(|| (pool.window.clone(), pool.remaining_percent));
        if pool.remaining_percent < tightest.1 {
            *tightest = (pool.window.clone(), pool.remaining_percent);
        }
    }
    let mut short_exhausted: BTreeMap<ProviderKind, bool> = BTreeMap::new();
    for pool in pools.iter().filter(|pool| pool.short) {
        let all = pool.members.iter().all(|member| member.exhausted);
        *short_exhausted.entry(pool.provider).or_insert(true) &= all;
    }
    for pool in pools.iter_mut().filter(|pool| pool.short) {
        if !short_exhausted.get(&pool.provider).copied().unwrap_or(false) {
            continue;
        }
        let Some((cycle_window, cycle_remaining)) = cycles.get(&pool.provider).cloned() else { continue };
        if cycle_remaining <= 0.0 {
            continue;
        }
        let Some(first) = pool.waves.first() else { continue };
        pool.unlock = Some(QuotaUnlock { at: first.at, remaining_after: first.remaining_after, cycle_window, cycle_remaining });
    }
}

/// The hint for one account's window, when it is a cycle longer than a day
/// that resets within 24 hours and the current pace leaves at least 10
/// points unused.
fn use_before_reset(
    entry: &ProviderLimits,
    window: &str,
    window_minutes: u64,
    used: f64,
    resets_at: Option<i64>,
    now: i64,
) -> Option<UseBeforeReset> {
    if window_minutes <= HINT_MIN_WINDOW_MINUTES {
        return None;
    }
    let resets_at = resets_at?;
    let left = resets_at - now;
    if left <= 0 || left > HINT_HORIZON_SECONDS {
        return None;
    }
    let window_seconds = window_minutes as f64 * 60.0;
    let elapsed = 1.0 - left as f64 / window_seconds;
    if !(MIN_ELAPSED..=1.0).contains(&elapsed) {
        return None;
    }
    let projected = (used / elapsed).min(100.0);
    let unused = round1(100.0 - projected);
    if unused < HINT_MIN_UNUSED {
        return None;
    }
    Some(UseBeforeReset {
        provider: entry.provider,
        instance: entry.instance.clone(),
        account_key: entry.account_key.clone(),
        window: window.to_string(),
        resets_at,
        unused_percent: unused,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::UsageLimit;

    const NOW: i64 = 1_800_000_000;
    const HOUR: i64 = 3600;
    const WEEK_MINUTES: u64 = 7 * 24 * 60;

    fn window(name: &str, minutes: u64, used: f64, resets_in: i64) -> UsageLimit {
        UsageLimit {
            name: name.into(),
            used_percent: used,
            window_minutes: Some(minutes),
            resets_at: Some(NOW + resets_in),
            resets_text: None,
        }
    }

    fn account(provider: ProviderKind, key: &str, plan: Option<&str>, limits: Vec<UsageLimit>) -> ProviderLimits {
        ProviderLimits {
            provider,
            limits,
            updated_at: Some(chrono::DateTime::from_timestamp(NOW, 0).unwrap()),
            source: None,
            plan: plan.map(str::to_string),
            stale: None,
            retry_at: None,
            instance: Some(key.split(':').next_back().unwrap_or(key).to_string()),
            account_key: Some(key.into()),
            machine_id: None,
            machine_name: None,
            pooled_from: Vec::new(),
            reset_credits: None,
        }
    }

    fn result(accounts: Vec<ProviderLimits>) -> UsageLimitsResult {
        UsageLimitsResult { accounts, ..Default::default() }
    }

    fn run(accounts: Vec<ProviderLimits>) -> QuotaForecast {
        forecast(&result(accounts), &BTreeSet::new(), &MeasuredCapacity::new(), NOW).expect("a forecast")
    }

    fn pool<'a>(forecast: &'a QuotaForecast, provider: ProviderKind, window: &str) -> &'a QuotaPool {
        forecast.pools.iter().find(|pool| pool.provider == provider && pool.window == window).expect("the pool")
    }

    #[test]
    fn a_single_account_pools_to_its_own_level() {
        let out = run(vec![account(ProviderKind::Codex, "codex:a@x.dev", None, vec![window("5h", 300, 40.0, 2 * HOUR)])]);
        let five = pool(&out, ProviderKind::Codex, "5h");
        assert_eq!((five.remaining_percent, five.members.len(), five.short), (60.0, 1, true));
        assert_eq!(five.members[0].share, 1.0);
        assert!(five.estimated, "an unknown capacity makes the pool an estimate");
        assert_eq!(five.members[0].capacity, QuotaCapacity::Assumed);
        assert!(five.waves.is_empty(), "a short window that is not limited forecasts no waves");
    }

    #[test]
    fn mixed_plan_capacities_weight_the_pool() {
        let out = run(vec![
            account(
                ProviderKind::ClaudeCode,
                "claude-code:big@x.dev",
                Some("Max 20x"),
                vec![window("Weekly", WEEK_MINUTES, 50.0, 30 * HOUR)],
            ),
            account(ProviderKind::ClaudeCode, "claude-code:small@x.dev", Some("Pro"), vec![window("Weekly", WEEK_MINUTES, 0.0, 60 * HOUR)]),
        ]);
        let weekly = pool(&out, ProviderKind::ClaudeCode, "Weekly");
        // (20 × 50 + 1 × 100) / 21.
        assert_eq!(weekly.remaining_percent, 52.4);
        assert!(weekly.estimated);
        let big = weekly.members.iter().find(|member| member.account_key.as_deref() == Some("claude-code:big@x.dev")).unwrap();
        assert_eq!((big.capacity, big.share), (QuotaCapacity::Plan, 0.952));
    }

    #[test]
    fn measured_capacity_weights_only_when_every_member_has_it() {
        let accounts = vec![
            account(ProviderKind::Codex, "codex:a@x.dev", None, vec![window("Weekly", WEEK_MINUTES, 80.0, 30 * HOUR)]),
            account(ProviderKind::Codex, "codex:b@x.dev", None, vec![window("Weekly", WEEK_MINUTES, 20.0, 60 * HOUR)]),
        ];
        let key = window_key("Weekly", WEEK_MINUTES);
        let mut measured = MeasuredCapacity::new();
        measured.insert(("codex:a@x.dev".into(), key.clone()), 3_000_000.0);
        measured.insert(("codex:b@x.dev".into(), key.clone()), 1_000_000.0);
        let out = forecast(&result(accounts.clone()), &BTreeSet::new(), &measured, NOW).unwrap();
        let weekly = pool(&out, ProviderKind::Codex, "Weekly");
        // (3 × 20 + 1 × 80) / 4.
        assert_eq!((weekly.remaining_percent, weekly.estimated), (35.0, false));
        assert!(weekly.members.iter().all(|member| member.capacity == QuotaCapacity::Measured));

        // Missing capacity data for one member: everyone falls back to estimates, equal here.
        measured.remove(&("codex:b@x.dev".into(), key));
        let out = forecast(&result(accounts), &BTreeSet::new(), &measured, NOW).unwrap();
        let weekly = pool(&out, ProviderKind::Codex, "Weekly");
        assert_eq!((weekly.remaining_percent, weekly.estimated), (50.0, true));
        let kinds: Vec<QuotaCapacity> = weekly.members.iter().map(|member| member.capacity).collect();
        assert_eq!(kinds, vec![QuotaCapacity::Measured, QuotaCapacity::Assumed]);
    }

    #[test]
    fn windows_that_differ_never_combine() {
        let mut unshaped = window("Credits", 60, 10.0, HOUR);
        unshaped.window_minutes = None;
        let out = run(vec![
            account(
                ProviderKind::Codex,
                "codex:a@x.dev",
                None,
                vec![window("5h", 300, 10.0, HOUR), window("Weekly", WEEK_MINUTES, 10.0, HOUR)],
            ),
            // Another provider, same window.
            account(ProviderKind::ClaudeCode, "claude-code:a@x.dev", None, vec![window("5h", 300, 90.0, HOUR)]),
            // Same provider and length, a model-scoped name.
            account(ProviderKind::Codex, "codex:b@x.dev", None, vec![window("Weekly (Spark)", WEEK_MINUTES, 70.0, HOUR), unshaped]),
        ]);
        let shapes: Vec<(ProviderKind, &str, usize)> =
            out.pools.iter().map(|pool| (pool.provider, pool.window.as_str(), pool.members.len())).collect();
        assert_eq!(shapes.len(), 4, "{shapes:?}");
        assert!(out.pools.iter().all(|pool| pool.members.len() == 1));
        assert!(!out.pools.iter().any(|pool| pool.window == "Credits"), "a window with no length never pools");
    }

    #[test]
    fn the_same_account_counts_once() {
        let mut older = account(ProviderKind::Codex, "codex:a@x.dev", None, vec![window("5h", 300, 90.0, HOUR)]);
        older.updated_at = Some(chrono::DateTime::from_timestamp(NOW - 600, 0).unwrap());
        older.machine_name = Some("studio".into());
        let newer = account(ProviderKind::Codex, "codex:a@x.dev", None, vec![window("5h", 300, 30.0, HOUR)]);
        let out = run(vec![older, newer]);
        let five = pool(&out, ProviderKind::Codex, "5h");
        assert_eq!((five.members.len(), five.remaining_percent), (1, 70.0));
    }

    #[test]
    fn blank_account_keys_do_not_collapse_distinct_accounts() {
        let mut first = account(ProviderKind::Codex, " ", None, vec![window("5h", 300, 40.0, HOUR)]);
        first.instance = Some("first".into());
        let mut second = account(ProviderKind::Codex, "", None, vec![window("5h", 300, 80.0, HOUR)]);
        second.instance = Some("second".into());
        let out = run(vec![first, second]);
        let five = pool(&out, ProviderKind::Codex, "5h");
        assert_eq!((five.members.len(), five.remaining_percent), (2, 40.0));
    }

    #[test]
    fn paused_signed_out_and_expired_accounts_never_count() {
        let mut signed_out = account(ProviderKind::Codex, "codex:out@x.dev", None, vec![window("5h", 300, 0.0, HOUR)]);
        signed_out.stale = Some(LimitsStale::SignedOut);
        let expired = account(ProviderKind::Codex, "codex:old@x.dev", None, vec![window("5h", 300, 0.0, -HOUR)]);
        let live = account(ProviderKind::Codex, "codex:live@x.dev", None, vec![window("5h", 300, 80.0, HOUR)]);
        let paused = account(ProviderKind::Antigravity, "antigravity:a@x.dev", None, vec![window("Daily", 1440, 0.0, HOUR)]);
        let out = forecast(
            &result(vec![signed_out, expired, live, paused]),
            &BTreeSet::from([ProviderKind::Antigravity]),
            &MeasuredCapacity::new(),
            NOW,
        )
        .unwrap();
        assert_eq!(out.pools.len(), 1);
        let five = pool(&out, ProviderKind::Codex, "5h");
        assert_eq!((five.members.len(), five.remaining_percent), (1, 20.0));
    }

    #[test]
    fn resets_within_thirty_minutes_form_one_wave() {
        let out = run(vec![
            account(ProviderKind::Codex, "codex:a@x.dev", None, vec![window("Weekly", WEEK_MINUTES, 100.0, 10 * HOUR)]),
            account(ProviderKind::Codex, "codex:b@x.dev", None, vec![window("Weekly", WEEK_MINUTES, 60.0, 10 * HOUR + 1500)]),
            account(ProviderKind::Codex, "codex:c@x.dev", None, vec![window("Weekly", WEEK_MINUTES, 20.0, 40 * HOUR)]),
            // Unused: its reset adds nothing and is no wave of its own.
            account(ProviderKind::Codex, "codex:d@x.dev", None, vec![window("Weekly", WEEK_MINUTES, 0.0, 80 * HOUR)]),
        ]);
        let weekly = pool(&out, ProviderKind::Codex, "Weekly");
        assert_eq!(weekly.remaining_percent, 55.0);
        let waves: Vec<(i64, usize, f64, f64)> =
            weekly.waves.iter().map(|wave| (wave.at - NOW, wave.accounts.len(), wave.remaining_before, wave.remaining_after)).collect();
        assert_eq!(waves, vec![(10 * HOUR, 2, 55.0, 95.0), (40 * HOUR, 1, 95.0, 100.0)]);
        assert!(weekly.members.iter().any(|member| member.exhausted), "a spent window recovers at its wave, not by retrying");
    }

    #[test]
    fn exhausted_short_windows_show_the_unlock_instead_of_zero() {
        let out = run(vec![
            account(
                ProviderKind::ClaudeCode,
                "claude-code:a@x.dev",
                None,
                vec![window("5h", 300, 100.0, 2 * HOUR), window("Weekly", WEEK_MINUTES, 40.0, 90 * HOUR)],
            ),
            account(
                ProviderKind::ClaudeCode,
                "claude-code:b@x.dev",
                None,
                vec![window("5h", 300, 100.0, 3 * HOUR), window("Weekly", WEEK_MINUTES, 70.0, 100 * HOUR)],
            ),
        ]);
        let five = pool(&out, ProviderKind::ClaudeCode, "5h");
        assert_eq!(five.remaining_percent, 0.0);
        let unlock = five.unlock.as_ref().expect("an unlock countdown");
        assert_eq!(
            (unlock.at - NOW, unlock.remaining_after, unlock.cycle_window.as_str(), unlock.cycle_remaining),
            (2 * HOUR, 50.0, "Weekly", 45.0)
        );
        assert!(pool(&out, ProviderKind::ClaudeCode, "Weekly").unlock.is_none());
    }

    #[test]
    fn no_unlock_while_any_short_window_has_room_or_the_cycle_is_spent() {
        let room = run(vec![
            account(
                ProviderKind::Codex,
                "codex:a@x.dev",
                None,
                vec![window("5h", 300, 100.0, HOUR), window("Weekly", WEEK_MINUTES, 40.0, 90 * HOUR)],
            ),
            account(ProviderKind::Codex, "codex:b@x.dev", None, vec![window("5h", 300, 50.0, HOUR)]),
        ]);
        assert!(pool(&room, ProviderKind::Codex, "5h").unlock.is_none());
        let spent = run(vec![account(
            ProviderKind::Codex,
            "codex:a@x.dev",
            None,
            vec![window("5h", 300, 100.0, HOUR), window("Weekly", WEEK_MINUTES, 100.0, 90 * HOUR)],
        )]);
        assert!(pool(&spent, ProviderKind::Codex, "5h").unlock.is_none());
    }

    #[test]
    fn use_before_reset_needs_a_long_window_a_near_reset_and_a_real_surplus() {
        // A week, resetting in 12h: 92.9% elapsed.
        let soon = |key: &str, used: f64, resets_in: i64| {
            account(ProviderKind::Codex, key, None, vec![window("Weekly", WEEK_MINUTES, used, resets_in)])
        };
        let out = run(vec![
            soon("codex:a@x.dev", 30.0, 12 * HOUR), // ~67.7 unused
            soon("codex:b@x.dev", 85.0, 12 * HOUR), // ~8.5 unused: under 10
            soon("codex:c@x.dev", 10.0, 30 * HOUR), // resets beyond 24h
            soon("codex:d@x.dev", 40.0, 6 * HOUR),
            soon("codex:e@x.dev", 40.0, 20 * HOUR),
            soon("codex:f@x.dev", 40.0, 2 * HOUR),
            // A day-long window is not longer than a day.
            account(ProviderKind::Antigravity, "antigravity:a@x.dev", None, vec![window("Daily", 1440, 0.0, HOUR)]),
            // A short window never hints.
            account(ProviderKind::ClaudeCode, "claude-code:a@x.dev", None, vec![window("5h", 300, 0.0, HOUR)]),
        ]);
        let named: Vec<(&str, i64)> =
            out.use_before_reset.iter().map(|hint| (hint.account_key.as_deref().unwrap_or(""), (hint.resets_at - NOW) / HOUR)).collect();
        assert_eq!(named, vec![("codex:f@x.dev", 2), ("codex:d@x.dev", 6), ("codex:a@x.dev", 12)], "the three soonest only");
        assert!(out.use_before_reset.iter().all(|hint| hint.unused_percent >= HINT_MIN_UNUSED));
    }

    #[test]
    fn plan_multiples_come_from_the_plan_name_only() {
        assert_eq!(plan_multiple(Some("Max 20x")), Some(20.0));
        assert_eq!(plan_multiple(Some("max (5x)")), Some(5.0));
        assert_eq!(plan_multiple(Some("Pro")), None);
        assert_eq!(plan_multiple(Some("Pro+")), None);
        assert_eq!(plan_multiple(None), None);
    }

    #[test]
    fn nothing_to_forecast_is_absent() {
        assert!(forecast(&UsageLimitsResult::default(), &BTreeSet::new(), &MeasuredCapacity::new(), NOW).is_none());
    }

    fn unsized_window(name: &str, used: f64, resets_in: i64) -> UsageLimit {
        UsageLimit { name: name.into(), used_percent: used, window_minutes: None, resets_at: Some(NOW + resets_in), resets_text: None }
    }

    #[test]
    fn model_scopes_come_from_each_drivers_window_names() {
        assert_eq!(model_scope(ProviderKind::ClaudeCode, "Opus this week").as_deref(), Some("Opus"));
        assert_eq!(model_scope(ProviderKind::ClaudeCode, "Sonnet This Week").as_deref(), Some("Sonnet"));
        assert_eq!(model_scope(ProviderKind::ClaudeCode, "This week"), None);
        assert_eq!(model_scope(ProviderKind::ClaudeCode, "Current session"), None);
        assert_eq!(model_scope(ProviderKind::Antigravity, "Gemini · Weekly").as_deref(), Some("Gemini"));
        assert_eq!(model_scope(ProviderKind::Cursor, "Auto + Composer").as_deref(), Some("Auto + Composer"));
        assert_eq!(model_scope(ProviderKind::Cursor, "Overall"), None);
        assert_eq!(model_scope(ProviderKind::Codex, "Weekly (Spark)"), None);
    }

    #[test]
    fn claude_model_weeks_forecast_as_weeks_beside_the_all_models_week() {
        let out = run(vec![
            account(
                ProviderKind::ClaudeCode,
                "claude-code:a@x.dev",
                None,
                vec![window("This week", WEEK_MINUTES, 40.0, 30 * HOUR), unsized_window("Opus this week", 80.0, 30 * HOUR)],
            ),
            account(
                ProviderKind::ClaudeCode,
                "claude-code:b@x.dev",
                None,
                vec![window("This week", WEEK_MINUTES, 20.0, 60 * HOUR), unsized_window("Opus this week", 60.0, 60 * HOUR)],
            ),
        ]);
        let opus = pool(&out, ProviderKind::ClaudeCode, "Opus this week");
        assert_eq!((opus.window_minutes, opus.scope.as_deref(), opus.remaining_percent), (WEEK_MINUTES, Some("Opus"), 30.0));
        assert_eq!(pool(&out, ProviderKind::ClaudeCode, "This week").scope, None);
        // 30% left on Opus against 70% for all models: the views differ.
        assert_eq!(out.split_views, vec![ProviderKind::ClaudeCode]);
        // The all-models week bounds Opus, so only it competes for the headline.
        let headline = &out.headlines[0];
        assert_eq!((headline.window.as_str(), headline.remaining_percent, headline.pools_compared), ("This week", 70.0, 1));
    }

    #[test]
    fn matching_model_readings_fold_into_the_all_models_view() {
        let out = run(vec![
            account(
                ProviderKind::Cursor,
                "cursor:a@x.dev",
                None,
                vec![window("Auto + Composer", 43_200, 30.0, 30 * HOUR), window("Overall", 43_200, 30.4, 30 * HOUR)],
            ),
            account(
                ProviderKind::Cursor,
                "cursor:b@x.dev",
                None,
                vec![window("Auto + Composer", 43_200, 50.0, 60 * HOUR), window("Overall", 43_200, 50.0, 60 * HOUR)],
            ),
        ]);
        assert!(out.split_views.is_empty(), "under a point apart reads the same");
        assert_eq!(pool(&out, ProviderKind::Cursor, "Auto + Composer").scope.as_deref(), Some("Auto + Composer"));
    }

    #[test]
    fn the_headline_is_the_cycle_pool_with_the_most_left() {
        let out = run(vec![
            account(
                ProviderKind::Antigravity,
                "antigravity:a@x.dev",
                None,
                vec![
                    window("Gemini · 5-hour", 300, 0.0, HOUR),
                    window("Gemini · Weekly", WEEK_MINUTES, 90.0, 20 * HOUR),
                    window("Claude · Weekly", WEEK_MINUTES, 30.0, 40 * HOUR),
                ],
            ),
            account(
                ProviderKind::Antigravity,
                "antigravity:b@x.dev",
                None,
                vec![window("Gemini · Weekly", WEEK_MINUTES, 70.0, 50 * HOUR), window("Claude · Weekly", WEEK_MINUTES, 50.0, 70 * HOUR)],
            ),
            account(ProviderKind::Codex, "codex:a@x.dev", None, vec![window("5h", 300, 10.0, HOUR)]),
        ]);
        assert_eq!(out.headlines.len(), 1, "a provider with only short windows has no headline");
        let headline = &out.headlines[0];
        assert_eq!(headline.provider, ProviderKind::Antigravity);
        assert_eq!((headline.window.as_str(), headline.scope.as_deref()), ("Claude · Weekly", Some("Claude")));
        assert_eq!((headline.remaining_percent, headline.accounts, headline.pools_compared), (60.0, 2, 2));
        assert_eq!(headline.waves, pool(&out, ProviderKind::Antigravity, "Claude · Weekly").waves);
        assert!(headline.estimated);
        // Only model-scoped readings: nothing to split against.
        assert!(out.split_views.is_empty());
    }
}
