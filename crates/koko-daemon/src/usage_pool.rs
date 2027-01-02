//! Pooled usage: pricing recorded turns, merging limit entries across
//! machines, and validating HTTP quota source payloads.
//!
//! The rules that keep pooled numbers honest:
//!
//! - Limits pool only by account key (`<kind>:<email>`). An entry without a
//!   known email never merges with another machine's entry, so two people
//!   sharing a machine, or two logins whose email was never read, stay
//!   distinct. Per window, the freshest reading wins.
//! - Recorded turns sum across machines: each turn is recorded once, by the
//!   daemon that ran it, so summing cannot double-count. A machine that
//!   cannot be reached contributes its last snapshot and is reported stale,
//!   never as zero.
//! - Costs price from the user's per-model prices when set (an
//!   API-equivalent estimate), else from the agent's reported cost, else
//!   from a known model's built-in list rate. Tokens with none of those are
//!   flagged unpriced instead of reading as free. A negative reported cost
//!   is bad data and reads as unreported, so a detail row from an older
//!   machine cannot subtract from pooled totals. Model mappings apply
//!   before totals and are reversible by editing settings.

use std::borrow::Cow;
use std::collections::BTreeMap;

use chrono::Timelike;
use koko_protocol::methods::{
    MachineUsageStatus, ProviderLimits, UsageDetailRow, UsageGroup, UsageLimitsResult, UsageRow, UsageSummaryParams,
};
use koko_protocol::{ProviderKind, Usage, UsageLimit, UsageSettings};

/// Price and group recorded turns. Mapping applies to the model first, then
/// the mapped model's price (when set) prices the tokens. Hours read in UTC.
#[cfg(test)]
pub fn summarize(detail: &[UsageDetailRow], pricing: &UsageSettings, group: UsageGroup) -> (Vec<UsageRow>, UsageRow) {
    summarize_in(detail, pricing, &UsageSummaryParams { group_by: group, ..Default::default() })
}

/// A kept snapshot may cover a wider window. Drop buckets entirely before `since` in UTC;
/// the boundary hour (day on older peers) cannot be subdivided without turn timestamps.
pub fn retain_cached_since(detail: &mut Vec<UsageDetailRow>, since: chrono::DateTime<chrono::Utc>) {
    let day = since.date_naive().to_string();
    let hour = since.hour() as u8;
    detail.retain(|row| row.day > day || (row.day == day && row.hour.is_none_or(|h| h >= hour)));
}

/// The key a row groups under for `hour` and `day_hour`: its UTC day and hour moved by `offset_minutes`
/// (minutes east of UTC). Rows from machines that kept no hour read `unknown`.
fn local_hour_key(row: &UsageDetailRow, offset_minutes: i32, with_day: bool) -> String {
    let Some(hour) = row.hour else { return UNKNOWN.to_string() };
    let Ok(day) = chrono::NaiveDate::parse_from_str(&row.day, "%Y-%m-%d") else { return UNKNOWN.to_string() };
    let Some(utc) = day.and_hms_opt(u32::from(hour), 0, 0) else { return UNKNOWN.to_string() };
    // Offsets that are not whole hours (India, Nepal) place the turn by the hour its start falls in.
    let local = utc + chrono::Duration::minutes(i64::from(offset_minutes));
    if with_day { local.format("%Y-%m-%dT%H").to_string() } else { local.format("%H").to_string() }
}

/// The key for a turn whose project or hour is not known.
pub const UNKNOWN: &str = "unknown";

/// Price and group recorded turns, keeping the provider dimension separate from the display key.
pub fn summarize_in(detail: &[UsageDetailRow], pricing: &UsageSettings, params: &UsageSummaryParams) -> (Vec<UsageRow>, UsageRow) {
    // Offsets beyond any real time zone are clamped, so a bad parameter cannot move a turn by days.
    let offset = params.utc_offset_minutes.unwrap_or(0).clamp(-14 * 60, 14 * 60);
    let mut rows: BTreeMap<(Cow<'_, str>, Option<ProviderKind>), UsageRow> = BTreeMap::new();
    let mut total = UsageRow { key: "total".into(), ..Default::default() };
    for row in detail {
        let model_label = row.model.as_deref().unwrap_or("(default)");
        // An encoded Cursor selection reads as the model it names, so it
        // groups, maps, and prices with plain rows for that model. Detail
        // rows stay as recorded, including rows pooled from older machines;
        // only this summary decodes. Fast mode keeps its own labeled row.
        let decoded = koko_store::decode_cursor_selection(model_label);
        let (model_id, fast) = match &decoded {
            Some((id, fast)) => (id.as_str(), *fast),
            None => (model_label, false),
        };
        let mapped = pricing.mapped_model(model_id);
        // Pi accumulates a missing /cost/total as zero. For API comparisons only,
        // use list rates for those tokens, never in place of a custom price.
        let pi_zero = params.api_equivalent && matches!(row.provider, ProviderKind::Pi | ProviderKind::Omp) && row.reported_cost_usd == 0.0;
        // A negative reported cost is no reported cost: price from the rate
        // table below, or read as unpriced, never subtract from the total.
        let has_reported_cost = row.has_reported_cost && row.reported_cost_usd >= 0.0;
        let reference = match (params.api_equivalent, row.provider, mapped) {
            (true, ProviderKind::Antigravity, "(default)" | "gemini-pro-orchestrator-neon") => "gemini-4-neon",
            _ => mapped,
        };
        let (cost, estimated, unpriced) = match pricing.price_for(mapped) {
            Some(price) => (price.cost(&row.usage), row.usage != Usage::default(), false),
            None if has_reported_cost && !pi_zero => (row.reported_cost_usd, false, false),
            None => {
                // Antigravity doesn't itemize planner/executor usage. The desktop
                // names Neon as the reference rate, not the model of every call.
                let estimate = koko_store::estimate_model_cost(Some(reference), &row.usage);
                (estimate.cost_usd.unwrap_or_default(), estimate.cost_usd.is_some(), estimate.unpriced)
            }
        };
        // Savings price from the same rate the cost would: a custom price
        // first, else the built-in list rate. A reported cost alone has no
        // rate split, so it never invents a figure.
        let cache_saved = match pricing.price_for(mapped) {
            Some(price) => price.cache_saved(&row.usage),
            None => koko_store::model_cache_saved(Some(reference), &row.usage),
        };
        let key = match params.group_by {
            UsageGroup::Provider => Cow::Borrowed(row.provider.as_str()),
            UsageGroup::Model if fast => Cow::Owned(format!("{mapped} (fast)")),
            UsageGroup::Model => Cow::Owned(mapped.to_string()),
            UsageGroup::Day => Cow::Borrowed(row.day.as_str()),
            UsageGroup::Thread => Cow::Borrowed(row.thread_id.as_str()),
            UsageGroup::Project => Cow::Borrowed(row.project.as_deref().filter(|name| !name.is_empty()).unwrap_or(UNKNOWN)),
            UsageGroup::Hour => Cow::Owned(local_hour_key(row, offset, false)),
            UsageGroup::DayHour => Cow::Owned(local_hour_key(row, offset, true)),
        };
        let provider = params.split_by_provider.then_some(row.provider);
        let entry = rows.entry((key, provider)).or_default();
        // Sum the total in detail order so changing the split cannot change floating-point rounding.
        for bucket in [entry, &mut total] {
            bucket.turns += row.turns;
            bucket.unmeasured_turns += row.unmeasured_turns.min(row.turns);
            bucket.partial_turns += row.partial_turns.min(row.turns);
            bucket.usage.add(&row.usage);
            bucket.cost_usd += cost;
            bucket.cost_estimated |= estimated;
            bucket.unpriced |= unpriced;
            if let Some(saved) = cache_saved {
                *bucket.cache_saved_usd.get_or_insert(0.0) += saved;
            }
        }
    }
    let rows = rows.into_iter().map(|((key, provider), row)| UsageRow { key: key.into_owned(), provider, ..row }).collect();
    (rows, total)
}

fn window_key(limit: &UsageLimit) -> String {
    // Name and length together name a window, as in the quota forecast:
    // model-scoped windows share a length with the all-models one (two
    // weeklies, several monthly meters), so length alone drops all but one.
    match limit.window_minutes {
        Some(minutes) => format!("window:{minutes}:{}", limit.name.trim().to_lowercase()),
        None => format!("name:{}", limit.name.trim().to_lowercase()),
    }
}

/// One machine's contribution to a pooled limits answer.
pub struct MachineLimits {
    pub status: MachineUsageStatus,
    pub result: UsageLimitsResult,
}

/// The entries of one machine worth pooling: per-account entries when the
/// machine reported them, plus provider entries for providers with no
/// per-account entry (their instance reads as the default account).
fn machine_entries(result: &UsageLimitsResult) -> Vec<ProviderLimits> {
    let mut entries: Vec<ProviderLimits> = Vec::new();
    for entry in &result.accounts {
        if !entry.limits.is_empty() {
            entries.push(entry.clone());
        }
    }
    for entry in &result.providers {
        let covered = entries.iter().any(|account| {
            account.provider == entry.provider
                && account.instance.as_deref().unwrap_or("default") == entry.instance.as_deref().unwrap_or("default")
        });
        if !covered && !entry.limits.is_empty() {
            entries.push(entry.clone());
        }
    }
    entries
}

/// Merge per-machine limit entries into pooled account entries. The same
/// account key pools into one entry whose windows come from the freshest
/// reading of each window; everything else stays machine-distinct.
pub fn pool_limits(sources: Vec<MachineLimits>) -> UsageLimitsResult {
    struct Contributor {
        machine_name: String,
        entry: ProviderLimits,
    }
    let mut groups: BTreeMap<String, Vec<Contributor>> = BTreeMap::new();
    let mut machines = Vec::new();
    for source in sources {
        machines.push(source.status.clone());
        for entry in machine_entries(&source.result) {
            let group_key = match &entry.account_key {
                Some(key) => format!("account:{key}"),
                None => format!(
                    "machine:{}:{}:{}",
                    source.status.machine_id,
                    entry.provider.as_str(),
                    entry.instance.as_deref().unwrap_or("default")
                ),
            };
            groups.entry(group_key).or_default().push(Contributor { machine_name: source.status.name.clone(), entry });
        }
    }
    let mut accounts: Vec<ProviderLimits> = Vec::new();
    for contributors in groups.into_values() {
        // Freshest first; a reading with no time counts as the oldest.
        let mut contributors = contributors;
        contributors.sort_by_key(|contributor| std::cmp::Reverse(contributor.entry.updated_at));
        let freshest = &contributors[0].entry;
        let mut windows: BTreeMap<String, UsageLimit> = BTreeMap::new();
        for contributor in &contributors {
            for limit in &contributor.entry.limits {
                windows.entry(window_key(limit)).or_insert_with(|| limit.clone());
            }
        }
        let mut limits: Vec<UsageLimit> = windows.into_values().collect();
        limits.sort_by_key(|limit| limit.window_minutes.unwrap_or(u64::MAX));
        let mut pooled_from: Vec<String> = Vec::new();
        for contributor in &contributors {
            if !pooled_from.contains(&contributor.machine_name) {
                pooled_from.push(contributor.machine_name.clone());
            }
        }
        accounts.push(ProviderLimits {
            provider: freshest.provider,
            limits,
            updated_at: contributors.iter().filter_map(|c| c.entry.updated_at).max(),
            source: freshest.source,
            plan: contributors.iter().find_map(|c| c.entry.plan.clone()),
            stale: freshest.stale,
            retry_at: freshest.retry_at,
            instance: freshest.instance.clone(),
            account_key: freshest.account_key.clone(),
            machine_id: freshest.machine_id.clone(),
            machine_name: freshest.machine_name.clone(),
            pooled_from,
            reset_credits: contributors.iter().find_map(|c| c.entry.reset_credits.clone()),
        });
    }
    accounts.sort_by(|a, b| {
        (a.provider.as_str(), a.account_key.clone().unwrap_or_default(), a.instance.clone().unwrap_or_default()).cmp(&(
            b.provider.as_str(),
            b.account_key.clone().unwrap_or_default(),
            b.instance.clone().unwrap_or_default(),
        ))
    });
    // The per-provider list keeps the freshest pooled entry per provider,
    // for surfaces that show one ring per provider.
    let mut providers: Vec<ProviderLimits> = Vec::new();
    for kind in ProviderKind::ALL {
        if let Some(entry) = accounts.iter().filter(|entry| entry.provider == kind).max_by(|a, b| a.updated_at.cmp(&b.updated_at)) {
            let mut global = entry.clone();
            global.instance = None;
            providers.push(global);
        }
    }
    UsageLimitsResult { providers, refreshing: Vec::new(), accounts, machines, quota_sources: Vec::new(), forecast: None }
}

/// A validated quota payload: windows bound to provider instances.
pub type QuotaWindows = Vec<(ProviderKind, Option<String>, Vec<UsageLimit>)>;

/// Validate an HTTP quota source payload. The shape is versioned; anything
/// else is an error naming the field that failed, so the source row can
/// show what to fix.
pub fn parse_quota_payload(
    value: &serde_json::Value,
    bound_provider: ProviderKind,
    bound_instance: Option<&str>,
) -> Result<QuotaWindows, String> {
    let object = value.as_object().ok_or("payload is not a JSON object")?;
    match object.get("version").and_then(|version| version.as_u64()) {
        Some(1) => {}
        Some(other) => return Err(format!("unsupported payload version {other}; this Koko reads version 1")),
        None => return Err("payload has no numeric \"version\"".into()),
    }
    let accounts = object.get("accounts").and_then(|accounts| accounts.as_array()).ok_or("payload has no \"accounts\" array")?;
    let mut bound: QuotaWindows = Vec::new();
    for (index, account) in accounts.iter().enumerate() {
        let at = format!("accounts[{index}]");
        let account = account.as_object().ok_or_else(|| format!("{at} is not an object"))?;
        let provider = match account.get("provider") {
            None => bound_provider,
            Some(provider) => provider
                .as_str()
                .and_then(|text| text.parse::<ProviderKind>().ok())
                .ok_or_else(|| format!("{at}.provider is not a known provider"))?,
        };
        let instance = match account.get("instance") {
            None => bound_instance.map(str::to_string),
            Some(instance) => Some(
                instance
                    .as_str()
                    .filter(|text| !text.is_empty() && text.len() <= 128)
                    .ok_or_else(|| format!("{at}.instance is not a valid account id"))?
                    .to_string(),
            ),
        };
        let windows =
            account.get("windows").and_then(|windows| windows.as_array()).ok_or_else(|| format!("{at} has no \"windows\" array"))?;
        let mut limits = Vec::new();
        for (window_index, window) in windows.iter().enumerate() {
            let at = format!("{at}.windows[{window_index}]");
            let window = window.as_object().ok_or_else(|| format!("{at} is not an object"))?;
            let name = window
                .get("name")
                .and_then(|name| name.as_str())
                .filter(|name| !name.trim().is_empty() && name.len() <= 64)
                .ok_or_else(|| format!("{at}.name is missing or too long"))?
                .to_string();
            let used_percent = window
                .get("used_percent")
                .and_then(|used| used.as_f64())
                .filter(|used| used.is_finite() && (0.0..=100.0).contains(used))
                .ok_or_else(|| format!("{at}.used_percent must be a number from 0 to 100"))?;
            let window_minutes = match window.get("window_minutes") {
                None => None,
                Some(minutes) => Some(
                    minutes
                        .as_u64()
                        .filter(|minutes| (1..=525_600).contains(minutes))
                        .ok_or_else(|| format!("{at}.window_minutes must be from 1 to 525600"))?,
                ),
            };
            let resets_at = match window.get("resets_at") {
                None => None,
                Some(reset) => {
                    Some(reset.as_i64().filter(|reset| *reset >= 0).ok_or_else(|| format!("{at}.resets_at must be a Unix time"))?)
                }
            };
            limits.push(UsageLimit { name, used_percent, window_minutes, resets_at, resets_text: None });
        }
        if !limits.is_empty() {
            bound.push((provider, instance, limits));
        }
    }
    Ok(bound)
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::methods::LimitsStale;
    use koko_protocol::{ModelMapping, ModelPrice};

    fn detail(
        day: &str,
        provider: ProviderKind,
        model: Option<&str>,
        thread: &str,
        input: u64,
        output: u64,
        cost: Option<f64>,
    ) -> UsageDetailRow {
        UsageDetailRow {
            day: day.into(),
            provider,
            model: model.map(str::to_string),
            thread_id: thread.into(),
            hour: None,
            project: None,
            turns: 1,
            unmeasured_turns: 0,
            partial_turns: 0,
            usage: Usage { input_tokens: input, output_tokens: output, cache_read_tokens: 0, cache_write_tokens: 0, ..Usage::default() },
            reported_cost_usd: cost.unwrap_or(0.0),
            has_reported_cost: cost.is_some(),
        }
    }

    fn pricing() -> UsageSettings {
        UsageSettings {
            untracked_providers: Default::default(),
            model_prices: vec![ModelPrice {
                model: "model-a".into(),
                input_per_million: 3.0,
                output_per_million: 15.0,
                cache_read_per_million: Some(0.3),
                cache_write_per_million: None,
                cache_write_1h_per_million: None,
            }],
            model_mappings: vec![ModelMapping { from: "model-a-preview".into(), to: "model-a".into() }],
        }
    }

    #[test]
    fn limits_selection_preserves_omp_usage() {
        let mut settings = pricing();
        settings.untracked_providers.insert(ProviderKind::Omp);
        let rows = [detail("2026-12-10", ProviderKind::Omp, Some("model-a"), "t1", 100, 20, None)];
        let (_, total) = summarize(&rows, &settings, UsageGroup::Model);
        assert_eq!(total.turns, 1);
        assert_eq!(total.usage.input_tokens, 100);
    }

    #[test]
    fn mapping_applies_before_totals_and_custom_prices_estimate() {
        let rows = vec![
            detail("2026-12-10", ProviderKind::ClaudeCode, Some("model-a"), "t1", 1_000_000, 100_000, Some(99.0)),
            detail("2026-12-10", ProviderKind::ClaudeCode, Some("model-a-preview"), "t2", 1_000_000, 0, None),
            detail("2026-12-10", ProviderKind::Codex, Some("model-b"), "t3", 500, 500, None),
        ];
        let (rows, total) = summarize(&rows, &pricing(), UsageGroup::Model);
        let a = rows.iter().find(|row| row.key == "model-a").unwrap();
        assert_eq!(a.turns, 2, "the preview id counts toward model-a");
        // (1M in + 100k out) + (1M in) at $3/$15 per million.
        assert!((a.cost_usd - 7.5).abs() < 1e-9, "custom price replaces the reported figure: {}", a.cost_usd);
        assert!(a.cost_estimated && !a.unpriced);
        let b = rows.iter().find(|row| row.key == "model-b").unwrap();
        assert!(b.unpriced && b.cost_usd == 0.0, "no price and no reported cost reads as unpriced, not free");
        assert!(total.cost_estimated && total.unpriced);
    }

    #[test]
    fn encoded_cursor_selections_group_map_and_price_by_model() {
        let encoded = "cursor-model:eyJpZCI6Imdyb2stNC41IiwicGFyYW1zIjpbeyJpZCI6ImZhc3QiLCJ2YWx1ZSI6ImZhbHNlIn1dfQ";
        let fast = "cursor-model:eyJpZCI6Imdyb2stNC41IiwicGFyYW1zIjpbeyJpZCI6ImZhc3QiLCJ2YWx1ZSI6InRydWUifV19";
        // Decodes to model-a-preview, which pricing() maps to model-a with a custom price.
        let preview = "cursor-model:eyJpZCI6Im1vZGVsLWEtcHJldmlldyIsInBhcmFtcyI6W119";
        let rows = vec![
            detail("2026-12-10", ProviderKind::Cursor, Some(encoded), "t1", 1_000_000, 0, None),
            detail("2026-12-10", ProviderKind::Cursor, Some("grok-4.5"), "t2", 1_000_000, 0, None),
            detail("2026-12-10", ProviderKind::Cursor, Some(fast), "t3", 1_000_000, 0, None),
            detail("2026-12-10", ProviderKind::Cursor, Some(preview), "t4", 1_000_000, 0, None),
            detail("2026-12-10", ProviderKind::Cursor, Some("cursor-model:not-base64!!"), "t5", 1_000_000, 0, None),
        ];
        let (rows, total) = summarize(&rows, &pricing(), UsageGroup::Model);
        let grok = rows.iter().find(|row| row.key == "grok-4.5").unwrap();
        assert_eq!(grok.turns, 2, "encoded and plain rows merge into one model row");
        assert_eq!(grok.cost_usd, 4.0, "2M input at the $2 grok-4.5 list rate");
        assert!(grok.cost_estimated && !grok.unpriced);
        let fast = rows.iter().find(|row| row.key == "grok-4.5 (fast)").unwrap();
        assert_eq!(fast.cost_usd, 2.0);
        assert!(fast.cost_estimated && !fast.unpriced, "fast is labeled and estimated at the model rate");
        let mapped = rows.iter().find(|row| row.key == "model-a").unwrap();
        assert_eq!(mapped.cost_usd, 3.0, "mapping and custom price keyed by plain name apply to encoded rows");
        assert!(mapped.cost_estimated && !mapped.unpriced);
        let bad = rows.iter().find(|row| row.key == "cursor-model:not-base64!!").unwrap();
        assert!(bad.unpriced && bad.cost_usd == 0.0, "undecodable stays as recorded and unpriced");
        assert_eq!(rows.len(), 4);
        assert_eq!(total.turns, 5);
    }

    #[test]
    fn api_equivalents_preserve_model_labels_and_real_charges() {
        let rows = [
            detail("2026-12-10", ProviderKind::Omp, Some("openai-codex/gpt-6.3-astra"), "t1", 1_000_000, 0, Some(0.0)),
            detail("2026-12-10", ProviderKind::Omp, Some("openai-codex/gpt-6.3-astra"), "t2", 1_000_000, 0, Some(1.5)),
            detail("2026-12-10", ProviderKind::Antigravity, None, "t3", 1_000_000, 0, None),
            detail("2026-12-10", ProviderKind::Antigravity, Some("gemini-pro-orchestrator-neon"), "t4", 1_000_000, 0, None),
        ];
        let settings = UsageSettings::default();
        let (_, reported) = summarize(&rows, &settings, UsageGroup::Model);
        assert_eq!(reported.cost_usd, 1.5);
        assert!(reported.unpriced);
        let params = UsageSummaryParams { group_by: UsageGroup::Model, api_equivalent: true, ..Default::default() };
        let (priced, total) = summarize_in(&rows, &settings, &params);
        assert!(total.cost_estimated && !total.unpriced);
        assert_eq!(priced.iter().find(|r| r.key == "openai-codex/gpt-6.3-astra").unwrap().cost_usd, 9.5);
        let default = priced.iter().find(|r| r.key == "(default)").unwrap();
        assert!(default.cost_usd > 0.0);
        assert_eq!(priced.iter().find(|r| r.key == "gemini-pro-orchestrator-neon").unwrap().cost_usd, default.cost_usd);
    }

    #[test]
    fn known_list_rates_price_unreported_codex_turns() {
        let mut row = detail("2026-12-10", ProviderKind::Codex, Some("gpt-6.2-sol"), "t1", 107_904, 3_702, None);
        row.usage.cache_read_tokens = 726_016;
        let (rows, total) = summarize(&[row], &UsageSettings::default(), UsageGroup::Model);
        assert!((rows[0].cost_usd - 0.325_429_6).abs() < 1e-9, "{}", rows[0].cost_usd);
        assert!(rows[0].cost_estimated && !rows[0].unpriced);
        assert!(total.cost_estimated && !total.unpriced);
        // 726,016 cache reads at $0.1 against the $2 input rate.
        let saved = rows[0].cache_saved_usd.expect("priced cache reads show savings");
        assert!((saved - 726_016.0 * 1.9 / 1_000_000.0).abs() < 1e-9, "{saved}");
        assert_eq!(total.cache_saved_usd, rows[0].cache_saved_usd);
    }

    #[test]
    fn cache_savings_stay_absent_without_a_priced_cache_read() {
        // Reported cost, unknown model: no rate split, no figure.
        let mut reported = detail("2026-12-10", ProviderKind::ClaudeCode, Some("model-b"), "t1", 100, 10, Some(1.0));
        reported.usage.cache_read_tokens = 500_000;
        // Priced model, no cache reads: absent, not zero.
        let priced = detail("2026-12-10", ProviderKind::Codex, Some("gpt-6.2-sol"), "t2", 100, 10, None);
        // Custom price with a cache rate prices the saving.
        let mut custom = detail("2026-12-10", ProviderKind::ClaudeCode, Some("model-a"), "t3", 0, 0, None);
        custom.usage.cache_read_tokens = 1_000_000;
        let (rows, total) = summarize(&[reported, priced, custom], &pricing(), UsageGroup::Model);
        let saved = |key: &str| rows.iter().find(|row| row.key == key).unwrap().cache_saved_usd;
        assert_eq!(saved("model-b"), None);
        assert_eq!(saved("gpt-6.2-sol"), None);
        assert_eq!(saved("model-a"), Some(2.7), "1M reads at $0.3 against $3 input");
        assert_eq!(total.cache_saved_usd, Some(2.7));
    }

    #[test]
    fn a_negative_reported_cost_reads_as_unreported_never_as_a_refund() {
        // Known rate: the turn prices from the rate table, not below zero.
        let known = detail("2026-01-01", ProviderKind::Codex, Some("gpt-6.2-sol"), "t1", 1_000_000, 0, Some(-4.0));
        let (rows, total) = summarize(&[known], &UsageSettings::default(), UsageGroup::Model);
        assert_eq!(rows[0].cost_usd, 2.0, "1M input at the $2 list rate replaces the negative figure");
        assert!(rows[0].cost_estimated && !rows[0].unpriced);
        assert_eq!(total.cost_usd, 2.0);

        // No known rate: unpriced at zero, and it cannot pull a real charge down.
        let rows = vec![
            detail("2026-01-01", ProviderKind::Codex, Some("gpt-unknown"), "t2", 1_000_000, 0, Some(-4.0)),
            detail("2026-01-01", ProviderKind::Codex, Some("gpt-unknown"), "t3", 10, 0, Some(1.5)),
            detail("2026-01-01", ProviderKind::Codex, Some("gpt-unknown"), "t4", 10, 0, Some(0.0)),
        ];
        let (rows, total) = summarize(&rows, &UsageSettings::default(), UsageGroup::Model);
        assert_eq!(total.cost_usd, 1.5, "the positive charge stands; zero stays measured; negative adds nothing");
        assert!(total.unpriced && !total.cost_estimated);
        assert_eq!(rows[0].cost_usd, 1.5);

        // A custom price still overrides, exactly as for a positive report.
        let custom = detail("2026-01-01", ProviderKind::ClaudeCode, Some("model-a"), "t5", 1_000_000, 0, Some(-99.0));
        let (rows, _) = summarize(&[custom], &pricing(), UsageGroup::Model);
        assert_eq!(rows[0].cost_usd, 3.0, "the custom $3 rate prices the tokens");
        assert!(rows[0].cost_estimated && !rows[0].unpriced);
    }

    #[test]
    fn removing_a_mapping_reverses_it() {
        let rows = vec![detail("2026-12-10", ProviderKind::ClaudeCode, Some("model-a-preview"), "t1", 10, 10, Some(1.0))];
        let (mapped, _) = summarize(&rows, &pricing(), UsageGroup::Model);
        assert_eq!(mapped[0].key, "model-a");
        let (unmapped, _) = summarize(&rows, &UsageSettings::default(), UsageGroup::Model);
        assert_eq!(unmapped[0].key, "model-a-preview");
        assert_eq!(unmapped[0].cost_usd, 1.0, "without a custom price the reported cost stands");
    }

    fn entry(provider: ProviderKind, instance: Option<&str>, key: Option<&str>, used: f64, updated: i64, machine: &str) -> ProviderLimits {
        ProviderLimits {
            provider,
            limits: vec![UsageLimit {
                name: "Weekly".into(),
                used_percent: used,
                window_minutes: Some(10_080),
                resets_at: Some(updated + 3600),
                resets_text: None,
            }],
            updated_at: chrono::DateTime::from_timestamp(updated, 0),
            source: None,
            plan: None,
            stale: None,
            retry_at: None,
            instance: instance.map(str::to_string),
            account_key: key.map(str::to_string),
            machine_id: Some(machine.into()),
            machine_name: Some(machine.into()),
            pooled_from: Vec::new(),
            reset_credits: None,
        }
    }

    fn machine(id: &str, reachable: bool, accounts: Vec<ProviderLimits>) -> MachineLimits {
        MachineLimits {
            status: MachineUsageStatus {
                machine_id: id.into(),
                name: id.into(),
                reachable,
                updated_at: None,
                stale: !reachable,
                unreadable_turns: 0,
            },
            result: UsageLimitsResult {
                providers: Vec::new(),
                refreshing: Vec::new(),
                accounts,
                machines: Vec::new(),
                quota_sources: Vec::new(),
                forecast: None,
            },
        }
    }

    #[test]
    fn the_same_account_pools_with_the_freshest_window() {
        let key = Some("codex:person@example.com");
        let pooled = pool_limits(vec![
            machine("laptop", true, vec![entry(ProviderKind::Codex, Some("default"), key, 40.0, 1000, "laptop")]),
            machine("studio", true, vec![entry(ProviderKind::Codex, Some("work"), key, 55.0, 2000, "studio")]),
        ]);
        assert_eq!(pooled.accounts.len(), 1, "one account, one entry");
        assert_eq!(pooled.accounts[0].limits[0].used_percent, 55.0, "the freshest reading wins");
        assert_eq!(pooled.accounts[0].pooled_from, ["studio", "laptop"]);
        assert_eq!(pooled.machines.len(), 2);
    }

    #[test]
    fn same_length_windows_with_different_names_both_pool() {
        let key = Some("antigravity:person@example.com");
        let weekly = |name: &str, used: f64| UsageLimit {
            name: name.into(),
            used_percent: used,
            window_minutes: Some(10_080),
            resets_at: None,
            resets_text: None,
        };
        let mut laptop = entry(ProviderKind::Antigravity, Some("default"), key, 40.0, 1000, "laptop");
        laptop.limits = vec![weekly("Gemini \u{b7} Weekly", 40.0), weekly("Claude \u{b7} Weekly", 70.0)];
        let mut studio = entry(ProviderKind::Antigravity, Some("default"), key, 55.0, 2000, "studio");
        studio.limits = vec![weekly("Gemini \u{b7} Weekly", 55.0), weekly("Claude \u{b7} Weekly", 80.0)];
        let pooled = pool_limits(vec![machine("laptop", true, vec![laptop]), machine("studio", true, vec![studio])]);
        assert_eq!(pooled.accounts.len(), 1, "one account, one entry");
        let limits = &pooled.accounts[0].limits;
        assert_eq!(limits.len(), 2, "both weeklies survive pooling: {limits:?}");
        assert!(limits.iter().any(|limit| limit.name == "Gemini \u{b7} Weekly" && limit.used_percent == 55.0));
        assert!(limits.iter().any(|limit| limit.name == "Claude \u{b7} Weekly" && limit.used_percent == 80.0));
    }

    #[test]
    fn distinct_accounts_and_unknown_emails_never_merge() {
        let pooled = pool_limits(vec![
            machine(
                "laptop",
                true,
                vec![
                    entry(ProviderKind::Codex, Some("default"), Some("codex:one@example.com"), 10.0, 1000, "laptop"),
                    entry(ProviderKind::Codex, Some("default"), None, 20.0, 1000, "laptop"),
                ],
            ),
            machine(
                "studio",
                false,
                vec![
                    entry(ProviderKind::Codex, Some("default"), Some("codex:two@example.com"), 30.0, 900, "studio"),
                    entry(ProviderKind::Codex, Some("default"), None, 40.0, 900, "studio"),
                ],
            ),
        ]);
        assert_eq!(pooled.accounts.len(), 4, "two known accounts and two unkeyed machine entries stay distinct");
        let studio = pooled.machines.iter().find(|m| m.machine_id == "studio").unwrap();
        assert!(!studio.reachable && studio.stale, "the offline machine is named stale, not dropped");
    }

    #[test]
    fn a_stale_freshest_reading_keeps_its_reason() {
        let key = Some("claude-code:person@example.com");
        let mut stale_entry = entry(ProviderKind::ClaudeCode, Some("default"), key, 70.0, 3000, "studio");
        stale_entry.stale = Some(LimitsStale::FromLastRun);
        let pooled = pool_limits(vec![
            machine("laptop", true, vec![entry(ProviderKind::ClaudeCode, Some("default"), key, 60.0, 2000, "laptop")]),
            machine("studio", false, vec![stale_entry]),
        ]);
        assert_eq!(pooled.accounts[0].limits[0].used_percent, 70.0);
        assert_eq!(pooled.accounts[0].stale, Some(LimitsStale::FromLastRun), "the pooled entry says why its values are old");
    }

    #[test]
    fn pooled_totals_sum_each_recorded_turn_once() {
        // The same account worked on two machines: each turn was recorded by
        // the daemon that ran it, so the pooled total is the plain sum.
        let rows = vec![
            detail("2026-01-01", ProviderKind::Codex, Some("gpt-x"), "t1", 1_000_000, 0, Some(2.0)),
            detail("2026-01-01", ProviderKind::Codex, Some("gpt-x"), "t2", 2_000_000, 0, Some(4.0)),
        ];
        let (rows, total) = summarize(&rows, &UsageSettings::default(), UsageGroup::Model);
        assert_eq!(rows.len(), 1);
        assert_eq!(total.turns, 2);
        assert_eq!(total.cost_usd, 6.0);
        assert!(!total.cost_estimated && !total.unpriced, "reported costs stay reported");
    }

    #[test]
    fn single_machine_totals_match_reported_costs_without_pricing() {
        let rows = vec![detail("2026-01-01", ProviderKind::ClaudeCode, Some("opus"), "t1", 500_000, 0, Some(1.25))];
        let (rows, total) = summarize(&rows, &UsageSettings::default(), UsageGroup::Provider);
        assert_eq!(rows[0].key, "claude-code");
        assert_eq!(total.cost_usd, 1.25);
        // A row with tokens but no reported cost and no price is unpriced, not free.
        let unreported = detail("2026-01-01", ProviderKind::ClaudeCode, Some("opus"), "t2", 100_000, 0, None);
        let (_, total) = summarize(&[unreported], &UsageSettings::default(), UsageGroup::Model);
        assert!(total.unpriced);
        assert_eq!(total.cost_usd, 0.0);
    }

    #[test]
    fn no_price_known_is_not_priced_at_zero() {
        // Partial pricing keeps the known amount and flags the missing part.
        let rows = vec![
            detail("2026-01-01", ProviderKind::Codex, Some("gpt-x"), "t1", 1_000_000, 0, Some(2.0)),
            detail("2026-01-01", ProviderKind::Codex, Some("gpt-y"), "t2", 1_000_000, 0, None),
        ];
        let (_, total) = summarize(&rows, &UsageSettings::default(), UsageGroup::Model);
        assert_eq!(total.cost_usd, 2.0, "the known amount stands");
        assert!(total.unpriced, "and the missing price is named");
        // All unpriced: no estimate at all, flagged unpriced rather than zero-priced.
        let (_, total) = summarize(&rows[1..], &UsageSettings::default(), UsageGroup::Model);
        assert_eq!(total.cost_usd, 0.0);
        assert!(total.unpriced && !total.cost_estimated);
        // An explicit zero price stays zero: estimated, not unpriced.
        let zero = UsageSettings {
            untracked_providers: Default::default(),
            model_prices: vec![ModelPrice {
                model: "gpt-y".into(),
                input_per_million: 0.0,
                output_per_million: 0.0,
                cache_read_per_million: None,
                cache_write_per_million: None,
                cache_write_1h_per_million: None,
            }],
            model_mappings: Vec::new(),
        };
        let (rows, total) = summarize(&rows[1..], &zero, UsageGroup::Model);
        assert_eq!(total.cost_usd, 0.0);
        assert!(total.cost_estimated && !total.unpriced, "priced at zero is a price");
        assert!(!rows[0].unpriced);
        // An agent-reported zero is also a price, not a missing one.
        let reported_zero = detail("2026-01-01", ProviderKind::Codex, Some("gpt-z"), "t3", 1000, 0, Some(0.0));
        let (_, total) = summarize(&[reported_zero], &UsageSettings::default(), UsageGroup::Model);
        assert!(!total.unpriced && !total.cost_estimated);
    }

    #[test]
    fn hours_move_to_the_askers_time_and_unknown_hours_stay_unknown() {
        let mut late = detail("2026-12-12", ProviderKind::ClaudeCode, None, "t1", 10, 5, Some(0.1));
        late.hour = Some(20);
        let mut early = detail("2026-12-13", ProviderKind::Codex, None, "t2", 7, 3, Some(0.1));
        early.hour = Some(1);
        let older = detail("2026-12-13", ProviderKind::Codex, None, "t3", 1, 1, Some(0.1));
        let rows = [late, early, older];

        // UTC+7: 20:00 UTC on the 12th is 03:00 on the 13th, and 01:00 UTC is 08:00.
        let mut params = UsageSummaryParams { group_by: UsageGroup::DayHour, utc_offset_minutes: Some(7 * 60), ..Default::default() };
        let (cells, total) = summarize_in(&rows, &UsageSettings::default(), &params);
        let keys: Vec<&str> = cells.iter().map(|row| row.key.as_str()).collect();
        assert_eq!(keys, ["2026-12-13T03", "2026-12-13T08", UNKNOWN]);
        assert_eq!(total.turns, 3);
        params.group_by = UsageGroup::Hour;
        let (hours, _) = summarize_in(&rows, &UsageSettings::default(), &params);
        assert_eq!(hours.iter().map(|row| row.key.as_str()).collect::<Vec<_>>(), ["03", "08", UNKNOWN]);
        // West of UTC the day moves back.
        params.group_by = UsageGroup::DayHour;
        params.utc_offset_minutes = Some(-5 * 60);
        let (cells, _) = summarize_in(&rows[..1], &UsageSettings::default(), &params);
        assert_eq!(cells[0].key, "2026-12-12T15");
        // A nonsense offset is clamped to a real time zone, never days away.
        params.utc_offset_minutes = Some(i32::MAX);
        let (cells, _) = summarize_in(&rows[..1], &UsageSettings::default(), &params);
        assert_eq!(cells[0].key, "2026-12-13T10");
    }

    #[test]
    fn provider_split_preserves_local_keys_totals_and_legacy_turns() {
        let mut first = detail("2026-12-12", ProviderKind::Codex, None, "t1", 10, 0, Some(0.5));
        first.hour = Some(20);
        let mut second = detail("2026-12-12", ProviderKind::ClaudeCode, None, "t2", 7, 0, Some(0.25));
        second.hour = first.hour;
        let mut silent = detail("2026-12-12", ProviderKind::Codex, None, "t3", 0, 0, None);
        silent.hour = first.hour;
        silent.unmeasured_turns = 1;
        let legacy = detail("2026-12-12", ProviderKind::Codex, None, "t4", 3, 0, None);
        let detail = [first, second, silent, legacy];
        let mut params: UsageSummaryParams =
            serde_json::from_value(serde_json::json!({ "group_by": "day_hour", "utc_offset_minutes": 420 })).unwrap();
        let usage = UsageSettings::default();
        let (merged, total) = summarize_in(&detail, &usage, &params);
        assert_eq!(merged.len(), 2);
        assert_eq!((merged[0].turns, merged[0].usage.input_tokens), (3, 17));
        assert!(serde_json::to_value(&merged[0]).unwrap().get("provider").is_none());

        params.split_by_provider = true;
        let (rows, split_total) = summarize_in(&detail, &usage, &params);
        assert_eq!(rows.len(), 3);
        let cell = |key: &str, kind| rows.iter().find(|r| r.key == key && r.provider == Some(kind)).unwrap();
        let codex = cell("2026-12-13T03", ProviderKind::Codex);
        assert_eq!((codex.turns, codex.unmeasured_turns, codex.usage.input_tokens), (2, 1, 10));
        assert_eq!(codex.cost_usd, 0.5);
        assert!(!codex.unpriced);
        assert_eq!(cell("2026-12-13T03", ProviderKind::ClaudeCode).usage.input_tokens, 7);
        assert!(cell(UNKNOWN, ProviderKind::Codex).unpriced);
        assert_eq!(serde_json::to_value(&split_total).unwrap(), serde_json::to_value(&total).unwrap());
        assert!(split_total.provider.is_none());
        assert_eq!((split_total.turns, split_total.unmeasured_turns, split_total.usage.input_tokens), (4, 1, 20));
    }

    #[test]
    fn stale_snapshots_exclude_older_days_and_hours_but_keep_overlapping_buckets() {
        let row = |day, hour| UsageDetailRow { hour, ..detail(day, ProviderKind::Codex, None, "t", 1, 0, None) };
        let mut cached = vec![
            row("2026-12-11", None),
            row("2026-12-12", Some(11)),
            row("2026-12-12", Some(12)),
            row("2026-12-12", None),
            row("2026-12-13", Some(0)),
        ];
        retain_cached_since(&mut cached, "2026-12-12T12:30:00Z".parse().unwrap());
        assert_eq!(cached.iter().map(|r| r.hour).collect::<Vec<_>>(), [Some(12), None, Some(0)]);
    }

    #[test]
    fn projects_group_by_name_across_machines_and_unknown_is_named() {
        let mut here = detail("2026-12-12", ProviderKind::ClaudeCode, None, "t1", 10, 5, Some(0.1));
        here.project = Some("koko".into());
        let mut there = detail("2026-12-12", ProviderKind::Codex, None, "t2", 4, 4, Some(0.1));
        there.project = Some("koko".into());
        let orphan = detail("2026-12-12", ProviderKind::Codex, None, "t3", 1, 1, Some(0.1));
        let (rows, _) = summarize(&[here, there, orphan], &UsageSettings::default(), UsageGroup::Project);
        assert_eq!(rows.len(), 2);
        let koko = rows.iter().find(|row| row.key == "koko").unwrap();
        assert_eq!((koko.turns, koko.usage.input_tokens), (2, 14));
        assert!(rows.iter().any(|row| row.key == UNKNOWN && row.turns == 1));
    }

    #[test]
    fn turns_without_telemetry_are_counted_as_unmeasured_not_as_zero() {
        let measured = detail("2026-12-12", ProviderKind::ClaudeCode, None, "t1", 10, 5, Some(0.1));
        let mut silent = detail("2026-12-12", ProviderKind::Cursor, None, "t2", 0, 0, None);
        silent.turns = 3;
        silent.unmeasured_turns = 3;
        let (rows, total) = summarize(&[measured, silent], &UsageSettings::default(), UsageGroup::Provider);
        let cursor = rows.iter().find(|row| row.key == "cursor").expect("a provider with real turns is listed");
        assert_eq!((cursor.turns, cursor.unmeasured_turns), (3, 3));
        assert!(!cursor.unpriced, "no tokens were reported, so nothing reads as unpriced");
        assert_eq!((total.turns, total.unmeasured_turns), (4, 3));
        assert_eq!(total.usage.input_tokens, 10);
    }

    #[test]
    fn quota_payloads_validate_or_name_the_bad_field() {
        let good = serde_json::json!({
            "version": 1,
            "accounts": [{ "windows": [{ "name": "Weekly", "used_percent": 42.5, "window_minutes": 10080, "resets_at": 1767225600 }] }]
        });
        let bound = parse_quota_payload(&good, ProviderKind::Codex, Some("default")).unwrap();
        assert_eq!(bound.len(), 1);
        assert_eq!(bound[0].0, ProviderKind::Codex);
        assert_eq!(bound[0].2[0].used_percent, 42.5);

        let bad_version = serde_json::json!({ "version": 2, "accounts": [] });
        assert!(parse_quota_payload(&bad_version, ProviderKind::Codex, None).unwrap_err().contains("version 2"));
        let bad_percent = serde_json::json!({ "version": 1, "accounts": [{ "windows": [{ "name": "Weekly", "used_percent": 140 }] }] });
        let error = parse_quota_payload(&bad_percent, ProviderKind::Codex, None).unwrap_err();
        assert!(error.contains("accounts[0].windows[0].used_percent"), "{error}");
        let bad_provider = serde_json::json!({ "version": 1, "accounts": [{ "provider": "nope", "windows": [] }] });
        assert!(parse_quota_payload(&bad_provider, ProviderKind::Codex, None).unwrap_err().contains("provider"));
    }
}
