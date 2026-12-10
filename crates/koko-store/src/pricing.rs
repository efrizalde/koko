//! List-price estimates for turns whose agent reports tokens but no cost (Codex).
//!
//! The rates are the ones Oh My Pi charges the same models with: its reported per-turn costs fit them exactly,
//! so a model shows the same pay-as-you-go figure whichever agent ran it. A model missing here keeps no cost.

use koko_protocol::Usage;

/// US dollars per million tokens: fresh input, output, cached input read.
struct Rate {
    input: f64,
    output: f64,
    cache_read: f64,
}

fn rate(model: &str) -> Option<Rate> {
    // `openai-codex/gpt-6.2-sol` (Oh My Pi's catalog id) prices like `gpt-6.2-sol`.
    let model = model.rsplit('/').next().unwrap_or(model);
    Some(match model {
        "gpt-6.2-sol" => Rate { input: 2.0, output: 10.0, cache_read: 0.1 },
        "gpt-6.1-terra" => Rate { input: 1.0, output: 5.0, cache_read: 0.05 },
        "gpt-6-luna" => Rate { input: 0.1, output: 0.5, cache_read: 0.01 },
        _ => return None,
    })
}

/// The estimated cost of `usage` on `model`, or `None` when the model has no known rate.
/// Codex counts cached input inside `input_tokens` (OpenAI's convention); the other agents count it apart.
pub(crate) fn estimate_cost(provider: &str, model: Option<&str>, usage: &Usage) -> Option<f64> {
    let rate = rate(model?)?;
    let fresh = if provider == "codex" { usage.input_tokens.saturating_sub(usage.cache_read_tokens) } else { usage.input_tokens };
    let dollars = fresh as f64 * rate.input + usage.output_tokens as f64 * rate.output + usage.cache_read_tokens as f64 * rate.cache_read;
    Some(dollars / 1_000_000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(input: u64, output: u64, cache_read: u64) -> Usage {
        Usage { input_tokens: input, output_tokens: output, cache_read_tokens: cache_read, cache_write_tokens: 0 }
    }

    #[test]
    fn matches_the_cost_oh_my_pi_reports_for_the_same_model() {
        // A recorded Oh My Pi turn on gpt-6.2-sol: reported $0.3254296.
        let cost = estimate_cost("omp", Some("openai-codex/gpt-6.2-sol"), &usage(107_904, 3_702, 726_016)).unwrap();
        assert!((cost - 0.325_429_6).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn codex_input_includes_its_cached_tokens() {
        let cost = estimate_cost("codex", Some("gpt-6.2-sol"), &usage(1_000_000, 0, 900_000)).unwrap();
        assert!((cost - (0.2 + 0.09)).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn unknown_models_stay_unpriced() {
        assert_eq!(estimate_cost("codex", Some("gpt-9-unknown"), &usage(1, 1, 0)), None);
        assert_eq!(estimate_cost("codex", None, &usage(1, 1, 0)), None);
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
            })
            .unwrap();
    }

    #[test]
    fn turns_without_a_reported_cost_are_priced_from_their_model() {
        let store = Store::open_in_memory().unwrap();
        let usage = Usage { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_tokens: 900_000, cache_write_tokens: 0 };
        turn(&store, ProviderKind::Codex, "gpt-6.2-sol", usage.clone(), None);
        turn(&store, ProviderKind::Codex, "gpt-6-luna", usage.clone(), None);
        turn(&store, ProviderKind::Codex, "gpt-9-unknown", usage.clone(), None);
        turn(&store, ProviderKind::Omp, "openai-codex/gpt-6.2-sol", usage, Some(5.0));
        let rows = store.usage_summary(None, UsageGroup::Provider).unwrap();
        let codex = rows.iter().find(|r| r.key == "codex").unwrap();
        // sol: 0.2 + 1.0 + 0.09; luna: 0.01 + 0.05 + 0.009; the unknown model adds nothing.
        assert_eq!(codex.turns, 3);
        assert!((codex.cost_usd - 1.359).abs() < 1e-9, "{}", codex.cost_usd);
        assert_eq!(codex.usage.input_tokens, 3_000_000);
        // A reported cost is kept as reported.
        assert!((rows.iter().find(|r| r.key == "omp").unwrap().cost_usd - 5.0).abs() < 1e-9);
    }
}
