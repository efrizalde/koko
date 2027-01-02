//! Offline list prices for usage without an agent-reported cost. These are estimates, not invoices.
//! Usage is pooled across requests, so its token count cannot select a per-request context tier.
//! Use standard short-context text rates without discounts. Cache writes price
//! at the short-term rate, except a recorded one-hour part at its own rate.
//! Basis for old rows (#1442): a turn recorded before its agent's split was kept
//! has no one-hour part, so all of its writes stay at the short-term rate. That
//! is not inferred from how an agent usually caches, and the Usage page says so.
//! A turn the agent reported at its fast speed tier (`Usage::fast`) shows as
//! "(fast)"; it prices at the standard rate, since no fast rate is listed here.

use koko_protocol::Usage;

/// USD per million tokens. An absent cache rate is unknown, not zero or the fresh-input price.
struct Rate {
    input: f64,
    output: f64,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
    /// One-hour cache-write rate. Only Anthropic models split writes this
    /// way, at twice the input rate; absent elsewhere, never guessed.
    cache_write_1h: Option<f64>,
}

fn base_model(model: &str) -> &str {
    // Agent catalogs qualify model IDs with a provider. Claude Code also marks the context window.
    let model = model.rsplit('/').next().unwrap_or(model);
    let model = if model.starts_with("claude-") { model.strip_suffix("[1m]").unwrap_or(model) } else { model };
    // Antigravity and Cursor append effort to the model ID. Keep version and product suffixes intact.
    match model.rsplit_once('-') {
        Some((base, "low" | "medium" | "high" | "xhigh" | "max" | "thinking"))
            if base.starts_with("claude-") || base.starts_with("gemini-") || base.starts_with("grok-") || base.starts_with("gpt-") =>
        {
            base
        }
        _ => model,
    }
}

/// Read a model selection with its settings as the model it names, with whether
/// it chose fast mode: Grok Build's `grok-4.7[context=500000,fast=true]`, or an
/// encoded Cursor one (`cursor-model:` plus base64 JSON holding `id` and `params`). Stored rows carry padding and alphabet variants, so both
/// alphabets decode with or without padding. Anything else is not a
/// selection this can name: `None`, never a guess.
pub fn decode_cursor_selection(model: &str) -> Option<(String, bool)> {
    // Only `[setting=value]`: other harnesses end a model's own id in brackets (`[1m]`).
    if let Some((id, settings)) = model.strip_suffix(']').and_then(|model| model.split_once('['))
        && !id.is_empty()
        && settings.split(',').all(|setting| setting.contains('='))
    {
        return Some((id.to_string(), settings.split(',').any(|setting| matches!(setting, "fast=true" | "fast=on"))));
    }
    let encoded = model.strip_prefix("cursor-model:")?.trim();
    if encoded.is_empty() || encoded.len() > 65_536 {
        return None;
    }
    let normalized: String = encoded
        .trim_end_matches('=')
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            c => c,
        })
        .collect();
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD_NO_PAD.decode(normalized).ok()?;
    let selection: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let id = selection.get("id")?.as_str().filter(|id| !id.is_empty() && id.trim() == *id)?;
    let mut fast = false;
    if let Some(params) = selection.get("params") {
        for param in params.as_array()? {
            let name = param.get("id")?.as_str()?;
            let value = param.get("value")?.as_str()?;
            fast |= name == "fast" && matches!(value, "true" | "on");
        }
    }
    Some((id.to_string(), fast))
}

fn rate(model: &str) -> Option<Rate> {
    // An encoded Cursor selection prices as the model it names. Fast mode
    // has no separate list rate here, so it estimates at the model rate and
    // the row still reads as an estimate.
    if let Some((id, _fast)) = decode_cursor_selection(model) {
        return rate(&id);
    }
    // 2026-12-13 snapshot: fresh input, output, cache read, cache write.
    let (input, output, cache_read, cache_write) = match base_model(model) {
        // https://developers.openai.com/api/docs/pricing and /api/docs/models/<id> (30-minute writes).
        "gpt-6.3-astra" | "gpt-6.2-astra" => (8.0, 40.0, Some(0.4), Some(10.0)),
        "gpt-6.2-sol" | "gpt-6.1-sol" => (2.0, 10.0, Some(0.1), Some(2.5)),
        "gpt-6.1-terra" => (1.0, 5.0, Some(0.05), Some(1.25)),
        "gpt-6-astra" => (10.0, 50.0, Some(1.0), Some(12.5)),
        "gpt-6-sol" => (2.0, 10.0, Some(0.2), Some(2.5)),
        "gpt-6-luna" => (0.1, 0.5, Some(0.01), Some(0.125)),
        "gpt-5.6" | "gpt-5.6-sol" => (5.0, 30.0, Some(0.5), Some(6.25)),
        "gpt-5.6-terra" => (2.0, 12.0, Some(0.2), Some(2.5)),
        "gpt-5.6-luna" => (0.2, 1.2, Some(0.02), Some(0.25)),
        "gpt-5.5" | "gpt-5.5-2026-04-23" => (5.0, 30.0, Some(0.5), None),
        "gpt-5.5-pro" | "gpt-5.4-pro" => (30.0, 180.0, None, None),
        "gpt-5.4" | "gpt-5.4-2026-03-05" => (2.5, 15.0, Some(0.25), None),
        "gpt-5.4-mini" | "gpt-5.4-mini-2026-03-17" => (0.75, 4.5, Some(0.075), None),
        "gpt-5.4-nano" => (0.2, 1.25, Some(0.02), None),
        "gpt-5.3-codex" | "gpt-5.2-codex" | "gpt-5.2" | "gpt-5.2-2025-12-11" => (1.75, 14.0, Some(0.175), None),
        "gpt-5.2-pro" => (21.0, 168.0, None, None),
        "gpt-5.1" | "gpt-5.1-2025-11-13" | "gpt-5.1-codex" | "gpt-5" | "gpt-5-2025-08-07" | "gpt-5-codex" => {
            (1.25, 10.0, Some(0.125), None)
        }
        "gpt-5-mini" | "gpt-5-mini-2025-08-07" | "gpt-5.1-codex-mini" => (0.25, 2.0, Some(0.025), None),
        "gpt-5-nano" => (0.05, 0.4, Some(0.005), None),
        "gpt-4.1" | "gpt-4.1-2025-04-14" | "o3" => (2.0, 8.0, Some(0.5), None),
        "gpt-4.1-mini" => (0.4, 1.6, Some(0.1), None),
        "gpt-4.1-nano" => (0.1, 0.4, Some(0.025), None),
        "gpt-4o" => (2.5, 10.0, Some(1.25), None),
        "gpt-4o-mini" => (0.15, 0.6, Some(0.075), None),
        "o4-mini" => (1.1, 4.4, Some(0.275), None),

        // https://platform.claude.com/docs/en/about-claude/pricing (5-minute writes).
        "claude-fable-5-2" | "claude-fable-5.2" | "claude-mythos-5-2" => (8.0, 40.0, Some(0.2), Some(10.0)),
        "claude-fable-5-1" | "claude-fable-5.1" | "claude-mythos-5-1" => (10.0, 50.0, Some(0.25), Some(12.5)),
        "claude-fable-5" | "claude-mythos-5" => (10.0, 50.0, Some(1.0), Some(12.5)),
        "claude-opus-5-5" | "claude-opus-5.5" => (4.0, 20.0, Some(0.2), Some(5.0)),
        "claude-opus-5"
        | "claude-opus-4-8"
        | "claude-opus-4.8"
        | "claude-opus-4-7"
        | "claude-opus-4.7"
        | "claude-opus-4-6"
        | "claude-opus-4.6"
        | "claude-opus-4-5"
        | "claude-opus-4.5"
        | "claude-opus-4-5-20251101" => (5.0, 25.0, Some(0.5), Some(6.25)),
        "claude-opus-4-1" | "claude-opus-4-1-20250805" | "claude-opus-4" | "claude-opus-4-20250514" | "claude-3-opus-20240229" => {
            (15.0, 75.0, Some(1.5), Some(18.75))
        }
        "claude-sonnet-5-5" | "claude-sonnet-5.5" => (2.0, 10.0, Some(0.1), Some(2.5)),
        "claude-sonnet-5" => (2.0, 10.0, Some(0.2), Some(2.5)),
        "claude-sonnet-4-6"
        | "claude-sonnet-4.6"
        | "claude-sonnet-4-5"
        | "claude-sonnet-4.5"
        | "claude-sonnet-4-5-20250929"
        | "claude-sonnet-4"
        | "claude-sonnet-4-20250514"
        | "claude-3-5-sonnet-20241022"
        | "claude-3-5-sonnet-20240620" => (3.0, 15.0, Some(0.3), Some(3.75)),
        "claude-haiku-5-5" | "claude-haiku-5.5" => (0.1, 0.5, Some(0.01), Some(0.125)),
        "claude-haiku-4-5" | "claude-haiku-4.5" | "claude-haiku-4-5-20251001" => (1.0, 5.0, Some(0.1), Some(1.25)),
        "claude-3-5-haiku" | "claude-3-5-haiku-20241022" => (0.8, 4.0, Some(0.08), Some(1.0)),

        // https://ai.google.dev/pricing and the historical Oh My Pi Google Antigravity catalog.
        "gemini-4-carbon" | "gemini-4-argon" => (4.0, 20.0, Some(0.2), None),
        "gemini-4-neon" => (3.0, 15.0, Some(0.15), None),
        "gemini-4-hydrogen" => (1.5, 7.5, Some(0.075), None),
        "gemini-3.8-flash" | "gemini-3.7-flash" | "gemini-3.6-flash" => (0.75, 3.75, Some(0.075), None),
        "gemini-3.5-flash" => (1.5, 9.0, Some(0.15), None),
        "gemini-3.5-flash-lite" | "gemini-3-5-flash-lite" | "gemini-2.5-flash" => (0.3, 2.5, Some(0.03), None),
        "gemini-3.1-pro" | "gemini-3.1-pro-preview" | "gemini-3-pro" | "gemini-3-pro-preview" => (2.0, 12.0, Some(0.2), None),
        "gemini-3.1-flash-lite" => (0.25, 1.5, Some(0.025), None),
        "gemini-3-flash-preview" => (0.5, 3.0, Some(0.05), None),
        "gemini-2.5-pro" => (1.25, 10.0, Some(0.125), None),
        "gemini-2.5-flash-lite" => (0.1, 0.4, Some(0.01), None),

        // https://docs.x.ai/developers/pricing and /migration/may-15-retirement (redirects to Grok 4.3).
        "grok-4.7" | "grok-4.6" => (2.0, 6.0, Some(0.5), None),
        "grok-4.5" => (2.0, 6.0, Some(0.3), None),
        "grok-4.3" | "grok-4.20" | "grok-4-0709" | "grok-code-fast-1" => (1.25, 2.5, Some(0.2), None),
        // https://api-docs.deepseek.com/quick_start/pricing (undiscounted peak rates).
        "deepseek-flash" | "deepseek-v4-flash" | "deepseek-v4.1-flash" | "deepseek-v4.1-flash-1017" => (0.3, 1.2, Some(0.006), None),
        "deepseek-v4-pro" => (1.32, 3.96, Some(0.044), None),

        // https://models.dev/api.json (first-party provider entries, not reseller prices).
        "kimi-k3.1-pro" => (2.0, 10.0, Some(0.2), Some(2.0)),
        "kimi-k3.1-pro-highspeed" => (4.0, 20.0, Some(0.2), Some(4.0)),
        "kimi-k3" => (3.0, 15.0, Some(0.3), Some(3.0)),
        "kimi-k2.7-code" => (0.95, 4.0, Some(0.19), None),
        "kimi-k2.7-code-highspeed" => (1.9, 8.0, Some(0.38), None),
        "kimi-k2.6" => (0.95, 4.0, Some(0.16), None),
        "glm-5.4" | "glm-5.3" | "glm-5.2" | "glm-5.1" => (1.4, 4.4, Some(0.26), None),
        "glm-5.3-flash" => (0.15, 0.5, Some(0.03), None),
        "glm-5.3-flashx" => (0.37, 1.25, Some(0.075), None),
        "glm-5-turbo" => (1.2, 4.0, Some(0.24), None),
        "glm-5" => (1.0, 3.2, Some(0.2), None),
        "glm-4.7" | "glm-4.6" | "glm-4.5" => (0.6, 2.2, Some(0.11), None),
        "MiniMax-M4" | "minimax-m4" => (0.8, 3.1, Some(0.05), None),
        "MiniMax-M3.1-Flash" | "minimax-m3.1-flash" => (0.15, 0.6, Some(0.015), None),
        "MiniMax-M3" | "minimax-m3" => (0.3, 1.2, Some(0.06), None),
        "MiniMax-M2.7" | "minimax-m2.7" => (0.3, 1.2, Some(0.06), Some(0.375)),
        "MiniMax-M2.5" | "minimax-m2.5" | "MiniMax-M2.1" | "minimax-m2.1" => (0.3, 1.2, Some(0.03), Some(0.375)),
        "MiniMax-M2" | "minimax-m2" => (0.3, 1.2, None, None),
        "qwen4-max" => (1.413, 4.24, Some(0.071), Some(1.767)),
        "qwen3.8-max" => (2.0, 6.0, Some(0.25), Some(2.5)),
        "qwen3.8-flash" => (0.113, 0.382, Some(0.014), Some(0.177)),
        "qwen3.7-flash" => (0.03, 0.13, Some(0.006), Some(0.0375)),
        "qwen3.6-plus" => (0.5, 3.0, Some(0.05), Some(0.625)),
        "qwen3-coder-flash" => (0.3, 1.5, Some(0.06), Some(0.375)),
        "codestral-latest" | "codestral-2508" => (0.3, 0.9, Some(0.03), None),
        "mistral-large-latest" | "mistral-large-4" => (0.7, 2.1, Some(0.07), None),
        "mistral-medium-latest" | "mistral-medium-2604" => (1.5, 7.5, Some(0.15), None),
        _ => return None,
    };
    let cache_write_1h = base_model(model).starts_with("claude-").then_some(input * 2.0);
    Some(Rate { input, output, cache_read, cache_write, cache_write_1h })
}

/// An estimate may cover only part of a row, e.g. output with unknown cache-write pricing.
#[derive(Debug, Default, PartialEq)]
pub struct CostEstimate {
    /// The known subtotal, absent if there were no tokens with a known rate.
    pub cost_usd: Option<f64>,
    /// At least one recorded token had no rate. Empty telemetry sets neither flag.
    pub unpriced: bool,
}

/// Price only unreported usage. `input_tokens` must exclude cached input (normalized by the store).
pub fn estimate_cost(model: Option<&str>, usage: &Usage) -> CostEstimate {
    // Only the priced totals count: the fast flag and the subset counts
    // (reasoning, other, one-hour writes) add no tokens of their own, so a
    // turn carrying only those is empty telemetry, never unpriced.
    if usage.input_tokens == 0 && usage.output_tokens == 0 && usage.cache_read_tokens == 0 && usage.cache_write_tokens == 0 {
        return CostEstimate::default();
    }
    let Some(rate) = model.and_then(rate) else {
        return CostEstimate { cost_usd: None, unpriced: true };
    };
    let mut dollars = None;
    let mut unpriced = false;
    // The one-hour part prices at its own rate, the rest at the short-term
    // rate. Capped so a subset larger than its total cannot invent tokens.
    let one_hour = usage.cache_write_1h_tokens.min(usage.cache_write_tokens);
    for (tokens, price) in [
        (usage.input_tokens, Some(rate.input)),
        (usage.output_tokens, Some(rate.output)),
        (usage.cache_read_tokens, rate.cache_read),
        (usage.cache_write_tokens - one_hour, rate.cache_write),
        (one_hour, rate.cache_write_1h),
    ] {
        if tokens == 0 {
            continue;
        }
        match price {
            Some(price) => *dollars.get_or_insert(0.0) += tokens as f64 * price,
            None => unpriced = true,
        }
    }
    CostEstimate { cost_usd: dollars.map(|d| d / 1_000_000.0), unpriced }
}

/// What cache reads saved against the full input price at the list rate.
/// Absent when the model or its cache-read rate is unknown, or nothing was
/// read from cache. Never zero for unknown.
pub fn cache_saved(model: Option<&str>, usage: &Usage) -> Option<f64> {
    if usage.cache_read_tokens == 0 {
        return None;
    }
    let rate = model.and_then(rate)?;
    let read = rate.cache_read?;
    let saved = usage.cache_read_tokens as f64 * (rate.input - read) / 1_000_000.0;
    (saved > 0.0).then_some(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(input: u64, output: u64, cache_read: u64) -> Usage {
        Usage { input_tokens: input, output_tokens: output, cache_read_tokens: cache_read, cache_write_tokens: 0, ..Usage::default() }
    }

    #[test]
    fn matches_the_cost_oh_my_pi_reports_for_the_same_model() {
        // A recorded Oh My Pi turn on gpt-6.2-sol: reported $0.3254296.
        let cost = estimate_cost(Some("openai-codex/gpt-6.2-sol"), &usage(107_904, 3_702, 726_016)).cost_usd.unwrap();
        assert!((cost - 0.325_429_6).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn qualified_models_use_their_list_rates_including_cache_writes() {
        let tokens = Usage { cache_write_tokens: 200_000, ..usage(100_000, 10_000, 500_000) };
        for (model, expected) in [
            ("openai-codex/gpt-6.3-astra", 3.4),
            ("anthropic/claude-opus-5-5[1m]", 1.7),
            ("claude-sonnet-5-5-medium", 0.85),
            ("samudra/claude-sonnet-5.5", 0.85),
            ("claude-haiku-4-5-20251001", 0.45),
        ] {
            let estimate = estimate_cost(Some(model), &tokens);
            assert!(!estimate.unpriced, "{model}");
            assert!((estimate.cost_usd.unwrap() - expected).abs() < 1e-9, "{model}");
        }
    }

    #[test]
    fn encoded_cursor_selections_decode_and_price_by_model() {
        // URL-safe alphabet, no padding, as the model picker writes them.
        let plain = "cursor-model:eyJpZCI6Imdyb2stNC41IiwicGFyYW1zIjpbeyJpZCI6ImZhc3QiLCJ2YWx1ZSI6ImZhbHNlIn1dfQ";
        let fast = "cursor-model:eyJpZCI6Imdyb2stNC41IiwicGFyYW1zIjpbeyJpZCI6ImZhc3QiLCJ2YWx1ZSI6InRydWUifV19";
        assert_eq!(decode_cursor_selection(plain), Some(("grok-4.5".into(), false)));
        assert_eq!(decode_cursor_selection(fast), Some(("grok-4.5".into(), true)));
        // Standard alphabet with padding, as older stored rows may carry.
        let padded = "cursor-model:eyJpZCI6Imdyb2stNC41IiwicGFyYW1zIjpbeyJpZCI6Im5vdGUiLCJ2YWx1ZSI6Ij8+PiJ9XX0=";
        let urlsafe = "cursor-model:eyJpZCI6Imdyb2stNC41IiwicGFyYW1zIjpbeyJpZCI6Im5vdGUiLCJ2YWx1ZSI6Ij8-PiJ9XX0";
        assert_eq!(decode_cursor_selection(padded), Some(("grok-4.5".into(), false)));
        assert_eq!(decode_cursor_selection(urlsafe), Some(("grok-4.5".into(), false)));
        // 1M input at the grok-4.5 list rate, fast or not, as an estimate.
        for selection in [plain, fast] {
            assert_eq!(estimate_cost(Some(selection), &usage(1_000_000, 0, 0)), CostEstimate { cost_usd: Some(2.0), unpriced: false });
        }
        // Undecodable selectors stay unpriced and are never guessed at.
        assert_eq!(decode_cursor_selection("grok-4.7[context=500000,fast=true]"), Some(("grok-4.7".into(), true)));
        assert_eq!(decode_cursor_selection("grok-4.7[context=500000]"), Some(("grok-4.7".into(), false)));
        assert_eq!(decode_cursor_selection("claude-opus-5-5[1m]"), None, "a model id's own brackets are not settings");
        for bad in ["cursor-model:not-base64!!", "cursor-model:eyJmb28iOiJiYXIifQ", "cursor-model:", "grok-4.5"] {
            assert_eq!(decode_cursor_selection(bad), None, "{bad}");
        }
        assert_eq!(
            estimate_cost(Some("cursor-model:not-base64!!"), &usage(1_000_000, 0, 0)),
            CostEstimate { cost_usd: None, unpriced: true }
        );
    }

    #[test]
    fn one_hour_cache_writes_price_above_short_term_writes() {
        // Sonnet list rates: $3 input, $3.75 short-term write, $6 one-hour.
        let split = Usage { cache_write_tokens: 1_000_000, cache_write_1h_tokens: 400_000, ..Usage::default() };
        assert_eq!(
            estimate_cost(Some("anthropic/claude-sonnet-4-6"), &split),
            CostEstimate { cost_usd: Some(4.65), unpriced: false },
            "600k short-term plus 400k one-hour"
        );
        // No one-hour part prices exactly as before.
        let short_only = Usage { cache_write_tokens: 1_000_000, ..Usage::default() };
        assert_eq!(estimate_cost(Some("anthropic/claude-sonnet-4-6"), &short_only), CostEstimate { cost_usd: Some(3.75), unpriced: false });
        // A model with no one-hour rate leaves that part unpriced, never
        // quietly at the short-term rate.
        let unknown = estimate_cost(Some("openai-codex/gpt-6.2-sol"), &split);
        assert!(unknown.unpriced && unknown.cost_usd.is_some(), "{unknown:?}");
    }

    #[test]
    fn cache_savings_need_a_priced_cache_read() {
        // 1M cache reads at $0.5 against the $5 input rate save $4.50.
        assert_eq!(cache_saved(Some("claude-opus-4-6"), &usage(0, 0, 1_000_000)), Some(4.5));
        assert_eq!(cache_saved(Some("claude-opus-4-6"), &usage(100, 0, 0)), None, "no cache read, no figure");
        assert_eq!(cache_saved(Some("gpt-5.5-pro"), &usage(0, 0, 1_000_000)), None, "unknown cache rate stays absent");
        assert_eq!(cache_saved(Some("no-such-model"), &usage(0, 0, 1_000_000)), None);
        assert_eq!(cache_saved(None, &usage(0, 0, 1_000_000)), None);
    }

    #[test]
    fn unknown_components_do_not_erase_known_cost_or_look_free() {
        let tokens = Usage { cache_write_tokens: 1_000_000, ..Usage::default() };
        let unknown = CostEstimate { cost_usd: None, unpriced: true };
        assert_eq!(estimate_cost(Some("gpt-5.4"), &tokens), unknown);
        assert_eq!(estimate_cost(Some("gpt-5.4-pro"), &usage(0, 0, 1)), unknown);
        assert_eq!(estimate_cost(Some("gpt-6.3-astra-preview"), &tokens), unknown);
        assert_eq!(estimate_cost(None, &tokens), unknown);
        assert_eq!(estimate_cost(None, &Usage::default()), CostEstimate::default());
        // A fast flag with no tokens is empty telemetry too, whatever the model.
        let fast_only = Usage { fast: true, ..Usage::default() };
        assert_eq!(estimate_cost(None, &fast_only), CostEstimate::default());
        assert_eq!(estimate_cost(Some("gpt-9-unknown"), &fast_only), CostEstimate::default());
        let mixed = Usage { input_tokens: 1_000_000, ..tokens };
        assert_eq!(
            estimate_cost(Some("google-antigravity/gemini-4-neon-xhigh"), &mixed),
            CostEstimate { cost_usd: Some(3.0), unpriced: true }
        );
    }
}

#[cfg(test)]
mod summary_tests {
    use crate::{Store, TurnUsageRow};
    use koko_protocol::{ProviderKind, ThreadId, TurnId, Usage, methods::UsageGroup};

    fn turn(store: &Store, provider: ProviderKind, model: &str, usage: Usage, cost_usd: Option<f64>) {
        store
            .usage_insert(&TurnUsageRow {
                turn_id: TurnId::new_v4(),
                thread_id: ThreadId::new_v4(),
                provider,
                model: Some(model.into()),
                usage,
                cost_usd,
                duration_ms: 1,
                at: chrono::Utc::now(),
                partial: false,
            })
            .unwrap();
    }

    #[test]
    fn detail_keeps_zero_missing_and_paid_tokens_apart_in_the_same_hour() {
        let store = Store::open_in_memory().unwrap();
        let thread_id = ThreadId::new_v4();
        let at = chrono::Utc::now();
        for (input_tokens, cost_usd) in [(10, Some(0.0)), (20, None), (30, Some(1.5))] {
            store
                .usage_insert(&TurnUsageRow {
                    turn_id: TurnId::new_v4(),
                    thread_id,
                    provider: ProviderKind::Pi,
                    model: Some("google/gemini-4-neon".into()),
                    usage: Usage { input_tokens, ..Usage::default() },
                    cost_usd,
                    duration_ms: 1,
                    at,
                    partial: false,
                })
                .unwrap();
        }
        let mut rows = store.usage_detail(None).unwrap();
        rows.sort_by_key(|row| row.usage.input_tokens);
        let costs: Vec<_> =
            rows.iter().map(|row| (row.usage.input_tokens, row.has_reported_cost.then_some(row.reported_cost_usd))).collect();
        assert_eq!(costs, [(10, Some(0.0)), (20, None), (30, Some(1.5))]);
    }

    #[test]
    fn one_hour_writes_estimate_split_and_reported_cost_wins() {
        let store = Store::open_in_memory().unwrap();
        let usage = Usage { cache_write_tokens: 1_000_000, cache_write_1h_tokens: 400_000, ..Usage::default() };
        turn(&store, ProviderKind::Pi, "anthropic/claude-sonnet-4-6", usage.clone(), None);
        turn(&store, ProviderKind::Pi, "anthropic/claude-sonnet-4-6", usage, Some(9.0));
        let rows = store.usage_summary(None, UsageGroup::Model).unwrap();
        let row = rows.iter().find(|r| r.key == "anthropic/claude-sonnet-4-6").unwrap();
        // The unreported turn estimates 600k at $3.75 plus 400k at $6 per
        // million; the reported turn keeps its $9 total untouched.
        assert!((row.cost_usd - 13.65).abs() < 1e-9, "{}", row.cost_usd);
        assert_eq!((row.usage.cache_write_tokens, row.usage.cache_write_1h_tokens), (2_000_000, 800_000));
        let detail = store.usage_detail(None).unwrap();
        assert_eq!(detail.iter().map(|r| r.usage.cache_write_1h_tokens).sum::<u64>(), 800_000);
    }

    #[test]
    fn fast_turns_group_apart_at_the_standard_rate_and_old_rows_stay_short_term() {
        let store = Store::open_in_memory().unwrap();
        let million = Usage { input_tokens: 1_000_000, ..Usage::default() };
        turn(&store, ProviderKind::ClaudeCode, "claude-opus-4-6", million.clone(), None);
        turn(&store, ProviderKind::ClaudeCode, "claude-opus-4-6", Usage { fast: true, ..million.clone() }, None);
        let rows = store.usage_summary(None, UsageGroup::Model).unwrap();
        let plain = rows.iter().find(|r| r.key == "claude-opus-4-6").unwrap();
        let fast = rows.iter().find(|r| r.key == "claude-opus-4-6 (fast)").unwrap();
        assert_eq!((plain.turns, fast.turns), (1, 1));
        assert!(fast.usage.fast && !plain.usage.fast);
        // No fast rate is listed, so the fast turn estimates at the standard rate, marked estimated.
        assert_eq!(fast.cost_usd, plain.cost_usd);
        assert!(fast.cost_estimated && !fast.unpriced);
        // Other groupings keep one row per key, and the pooled detail carries the tier.
        let by_provider = store.usage_summary(None, UsageGroup::Provider).unwrap();
        assert_eq!(by_provider.len(), 1);
        assert_eq!(by_provider[0].turns, 2);
        let detail = store.usage_detail(None).unwrap();
        assert_eq!(detail.iter().filter(|r| r.usage.fast).count(), 1);
        // A row recorded before the split has no one-hour part: all writes at the short-term rate.
        let old = Usage { cache_write_tokens: 1_000_000, ..Usage::default() };
        assert!(
            super::estimate_cost(Some("claude-opus-4-6"), &Usage { cache_write_1h_tokens: 1_000_000, ..old.clone() }).cost_usd
                > super::estimate_cost(Some("claude-opus-4-6"), &old).cost_usd
        );
    }

    #[test]
    fn cache_only_turns_distinguish_known_partial_reported_and_missing_costs() {
        let store = Store::open_in_memory().unwrap();
        let writes = Usage { cache_write_tokens: 1_000_000, ..Usage::default() };
        turn(&store, ProviderKind::ClaudeCode, "claude-opus-5-5[1m]", writes.clone(), None);
        turn(&store, ProviderKind::ClaudeCode, "claude-opus-5-5[1m]", writes.clone(), Some(0.0));
        turn(&store, ProviderKind::Codex, "gpt-5.4", Usage { output_tokens: 100_000, ..writes }, None);
        turn(&store, ProviderKind::Codex, "gpt-5.4", Usage::default(), None);
        let rows = store.usage_summary(None, UsageGroup::Model).unwrap();
        let claude = rows.iter().find(|r| r.key == "claude-opus-5-5[1m]").unwrap();
        assert_eq!(claude.cost_usd, 5.0, "reported zero is not repriced");
        assert!(claude.cost_estimated && !claude.unpriced);
        let codex = rows.iter().find(|r| r.key == "gpt-5.4").unwrap();
        assert_eq!(codex.cost_usd, 1.5);
        assert!(codex.cost_estimated && codex.unpriced);
        assert_eq!(codex.unmeasured_turns, 1);
    }

    #[test]
    fn turns_without_a_reported_cost_are_priced_from_their_model() {
        let store = Store::open_in_memory().unwrap();
        let usage = Usage {
            input_tokens: 1_000_000,
            output_tokens: 100_000,
            cache_read_tokens: 900_000,
            cache_write_tokens: 0,
            ..Usage::default()
        };
        turn(&store, ProviderKind::Codex, "gpt-6.2-sol", usage.clone(), None);
        turn(&store, ProviderKind::Codex, "gpt-6-luna", usage.clone(), None);
        turn(&store, ProviderKind::Codex, "gpt-9-unknown", usage.clone(), None);
        turn(&store, ProviderKind::Omp, "openai-codex/gpt-6.2-sol", usage, Some(5.0));
        let rows = store.usage_summary(None, UsageGroup::Provider).unwrap();
        let codex = rows.iter().find(|r| r.key == "codex").unwrap();
        // Codex's 1M input includes its 900k cached reads: 100k uncached each.
        // sol: 0.2 + 1.0 + 0.09; luna: 0.01 + 0.05 + 0.009; the unknown model adds nothing.
        assert_eq!(codex.turns, 3);
        assert!((codex.cost_usd - 1.359).abs() < 1e-9, "{}", codex.cost_usd);
        assert!(codex.cost_estimated, "known list rates are estimates");
        assert!(codex.unpriced, "the unknown model remains visibly unpriced");
        assert_eq!((codex.usage.input_tokens, codex.usage.cache_read_tokens), (300_000, 2_700_000));
        // Other agents count cached input apart already: theirs is left alone.
        assert_eq!(rows.iter().find(|r| r.key == "omp").unwrap().usage.input_tokens, 1_000_000);
        // A reported cost is kept as reported.
        let omp = rows.iter().find(|r| r.key == "omp").unwrap();
        assert!((omp.cost_usd - 5.0).abs() < 1e-9);
        assert!(!omp.cost_estimated && !omp.unpriced);

        // Detail rows carry the same normalized Codex token basis and split
        // reported from unreported costs for pooled pricing.
        let detail = store.usage_detail(None).unwrap();
        let codex_detail: Vec<_> = detail.iter().filter(|r| r.provider == ProviderKind::Codex).collect();
        assert_eq!(codex_detail.iter().map(|r| r.usage.input_tokens).sum::<u64>(), 300_000);
        assert!(codex_detail.iter().all(|r| !r.has_reported_cost));
    }

    #[test]
    fn cached_input_is_counted_once_for_every_basis() {
        let store = Store::open_in_memory().unwrap();
        // Cache larger than fresh input on every basis. Agents whose input
        // includes cache reads and writes are stored raw (1000 = 50 fresh +
        // 800 read + 150 write); the rest store fresh input apart, or are
        // split at parse time, so their stored input is already 50.
        let raw = Usage { input_tokens: 1_000, output_tokens: 10, cache_read_tokens: 800, cache_write_tokens: 150, ..Usage::default() };
        let fresh = Usage { input_tokens: 50, ..raw.clone() };
        for provider in [ProviderKind::Codex, ProviderKind::Cursor, ProviderKind::GrokBuild] {
            turn(&store, provider, "gpt-6.2-sol", raw.clone(), None);
        }
        for provider in [
            ProviderKind::ClaudeCode,
            ProviderKind::Opencode,
            ProviderKind::Pi,
            ProviderKind::Omp,
            ProviderKind::Antigravity,
            ProviderKind::Muse,
            ProviderKind::Acp,
        ] {
            turn(&store, provider, "gpt-6.2-sol", fresh.clone(), None);
        }
        // A reported zero on the same model is not re-priced.
        turn(&store, ProviderKind::Cursor, "gpt-6.2-sol", raw.clone(), Some(0.0));

        let rows = store.usage_summary(None, UsageGroup::Provider).unwrap();
        for row in &rows {
            let turns = if row.key == "cursor" { 2 } else { 1 };
            assert_eq!(row.usage.input_tokens, 50 * turns, "{} fresh input", row.key);
            assert_eq!(row.usage.cache_read_tokens, 800 * turns, "{} cache reads", row.key);
            assert_eq!(row.usage.cache_write_tokens, 150 * turns, "{} cache writes", row.key);
            // Only the no-cost turn prices from the list rate, once per agent:
            // 50 fresh, 10 output, 800 read, 150 write at the sol rates.
            assert!(row.cost_usd > 0.0 && row.cost_estimated, "{} no-cost estimate", row.key);
        }
        let cursor = rows.iter().find(|r| r.key == "cursor").unwrap();
        let codex = rows.iter().find(|r| r.key == "codex").unwrap();
        assert!((cursor.cost_usd - codex.cost_usd).abs() < 1e-12, "reported zero adds no estimate");

        let detail = store.usage_detail(None).unwrap();
        assert!(detail.iter().all(|r| r.usage.input_tokens == 50), "detail uses the same basis");
        assert_eq!(detail.iter().filter(|r| r.has_reported_cost).count(), 1, "only the zero was reported");
    }

    #[test]
    fn stored_negative_costs_read_as_unreported_without_a_migration() {
        let store = Store::open_in_memory().unwrap();
        let million = Usage { input_tokens: 1_000_000, ..Usage::default() };
        // Rows as stored before the insert guard: written positive, then
        // rewritten negative directly, bypassing `usage_insert`.
        turn(&store, ProviderKind::Codex, "gpt-6.2-sol", million.clone(), Some(9.0));
        turn(&store, ProviderKind::Codex, "gpt-9-unknown", million.clone(), Some(8.0));
        turn(&store, ProviderKind::Codex, "gpt-9-unknown", Usage::default(), Some(7.0));
        store
            .with(|c| {
                c.execute("UPDATE turn_usage SET cost_usd = -cost_usd WHERE cost_usd IN (9.0, 8.0, 7.0)", [])?;
                Ok(())
            })
            .unwrap();
        // A real charge and a measured zero on the known model stand as reported.
        turn(&store, ProviderKind::Codex, "gpt-6.2-sol", Usage { input_tokens: 10, ..Usage::default() }, Some(1.5));
        turn(&store, ProviderKind::Codex, "gpt-6.2-sol", Usage { input_tokens: 20, ..Usage::default() }, Some(0.0));
        // New negative reports are recorded as unreported at insert.
        turn(&store, ProviderKind::Omp, "ingest-model", Usage { input_tokens: 5, ..Usage::default() }, Some(-1.0));

        let detail = store.usage_detail(None).unwrap();
        let negative: Vec<_> = detail.iter().filter(|r| r.usage.input_tokens == 1_000_000).collect();
        assert_eq!(negative.len(), 2);
        assert!(negative.iter().all(|r| !r.has_reported_cost && r.reported_cost_usd == 0.0), "stored negatives report no cost");
        let zero = detail.iter().find(|r| r.usage.input_tokens == 20).unwrap();
        assert!(zero.has_reported_cost && zero.reported_cost_usd == 0.0, "reported zero stays a measurement");
        let ingested = detail.iter().find(|r| r.model.as_deref() == Some("ingest-model")).unwrap();
        assert!(!ingested.has_reported_cost, "a new negative report is stored as unreported");

        let rows = store.usage_summary(None, UsageGroup::Model).unwrap();
        let sol = rows.iter().find(|r| r.key == "gpt-6.2-sol").unwrap();
        // $1.50 reported + the negative turn's 1M input at the $2 list rate;
        // the zero turn is not repriced and nothing subtracts.
        assert_eq!(sol.cost_usd, 3.5);
        assert!(sol.cost_estimated && !sol.unpriced);
        let unknown = rows.iter().find(|r| r.key == "gpt-9-unknown").unwrap();
        assert_eq!(unknown.cost_usd, 0.0, "no rate and no valid report: unpriced, never negative");
        assert!(unknown.unpriced && !unknown.cost_estimated);
        assert_eq!(unknown.unmeasured_turns, 1, "no tokens and no valid cost is unmeasured");
    }

    #[test]
    fn encoded_cursor_rows_group_with_plain_rows_and_price_by_model() {
        let store = Store::open_in_memory().unwrap();
        let million = Usage { input_tokens: 1_000_000, ..Usage::default() };
        let encoded = "cursor-model:eyJpZCI6Imdyb2stNC41IiwicGFyYW1zIjpbeyJpZCI6ImZhc3QiLCJ2YWx1ZSI6ImZhbHNlIn1dfQ";
        let fast = "cursor-model:eyJpZCI6Imdyb2stNC41IiwicGFyYW1zIjpbeyJpZCI6ImZhc3QiLCJ2YWx1ZSI6InRydWUifV19";
        turn(&store, ProviderKind::Cursor, encoded, million.clone(), None);
        turn(&store, ProviderKind::Cursor, "grok-4.5", million.clone(), None);
        turn(&store, ProviderKind::Cursor, fast, million.clone(), None);
        turn(&store, ProviderKind::Cursor, "cursor-model:not-base64!!", million, None);

        let rows = store.usage_summary(None, UsageGroup::Model).unwrap();
        let grok = rows.iter().find(|r| r.key == "grok-4.5").unwrap();
        assert_eq!(grok.turns, 2, "encoded and plain rows merge into one model row");
        assert_eq!(grok.cost_usd, 4.0, "2M input at the $2 grok-4.5 list rate");
        assert!(grok.cost_estimated && !grok.unpriced);
        let fast = rows.iter().find(|r| r.key == "grok-4.5 (fast)").unwrap();
        assert_eq!(fast.turns, 1);
        assert_eq!(fast.cost_usd, 2.0);
        assert!(fast.cost_estimated && !fast.unpriced, "fast estimates at the model rate, marked estimated");
        let bad = rows.iter().find(|r| r.key == "cursor-model:not-base64!!").unwrap();
        assert_eq!(bad.cost_usd, 0.0);
        assert!(bad.unpriced && !bad.cost_estimated, "undecodable stays as recorded and unpriced");
        assert_eq!(rows.len(), 3, "the rest of the summary still reads");
    }
}
