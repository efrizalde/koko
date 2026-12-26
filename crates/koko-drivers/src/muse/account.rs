//! Muse Code's account: who is signed in, the plan's allowance, and the model list.
//!
//! Seen from a real `muse` 1.5.5:
//! - `muse usage --json` starts no model turn. Signed out it exits 1 with "not logged in: run `muse login`
//!   first"; on an API key it answers `{"schemaVersion":1,"allowance":null,"reason":"api_key"}`.
//! - The login is `auth.json` in `$XDG_CONFIG_HOME/muse` (else `~/.config/muse`), `providers.meta`. Sessions
//!   live in the data folder instead, so accounts with their own config folder still share conversations.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use koko_protocol::methods::{AccountIdentity, AccountStatus};
use koko_protocol::{ProviderKind, ProviderModel, UsageLimit};
use serde_json::{Value, json};

use super::items::text;
use crate::{ProbeContext, Result};

/// The longest a `muse usage` read may take. It asks Meta, and the launcher adds seconds on Windows.
const USAGE_TIMEOUT: Duration = Duration::from_secs(20);
/// Muse's rolling window, when a reading does not say how long it is (its docs: five hours).
const WINDOW_MINUTES: u64 = 300;
const WEEK_MINUTES: u64 = 7 * 24 * 60;

pub(super) enum Allowance {
    SignedOut,
    /// Signed in, with the plan's limits when there are any (none on an API key).
    SignedIn {
        limits: Vec<UsageLimit>,
        api_key: bool,
    },
    Unknown,
}

async fn allowance(context: &ProbeContext) -> Allowance {
    let Ok(bin) = crate::binary::resolve(ProviderKind::Muse, context.binary.as_ref()) else { return Allowance::Unknown };
    let mut command = super::command(&bin, &context.env);
    command.args(["usage", "--json"]).stdin(Stdio::null()).kill_on_drop(true);
    if let Some(cwd) = context.cwd.as_deref() {
        command.current_dir(cwd);
    }
    match tokio::time::timeout(USAGE_TIMEOUT, crate::process_tree::output(&mut command)).await {
        Ok(Ok(output)) => {
            parse_allowance(output.status.success(), &String::from_utf8_lossy(&output.stdout), &String::from_utf8_lossy(&output.stderr))
        }
        _ => Allowance::Unknown,
    }
}

pub(super) fn parse_allowance(ok: bool, stdout: &str, stderr: &str) -> Allowance {
    if !ok {
        let said = format!("{stdout}\n{stderr}").to_ascii_lowercase();
        return if said.contains("not logged in") { Allowance::SignedOut } else { Allowance::Unknown };
    }
    match serde_json::from_str::<Value>(stdout.trim()) {
        Ok(value) => {
            Allowance::SignedIn { limits: usage_limits(&value["allowance"]).unwrap_or_default(), api_key: value["reason"] == "api_key" }
        }
        Err(_) => Allowance::Unknown,
    }
}

/// The account's two limits, from `usage/changed`, `usage/read` or `muse usage --json`: one rolling window
/// and one week. A percentage can pass 100.
pub(super) fn usage_limits(usage: &Value) -> Option<Vec<UsageLimit>> {
    let limit = |name: &str, value: &Value, minutes: u64| {
        Some(UsageLimit {
            name: name.into(),
            used_percent: value["usedPercent"].as_f64().filter(|percent| percent.is_finite() && *percent >= 0.0)?,
            window_minutes: Some(value["windowDurationMins"].as_u64().filter(|minutes| *minutes > 0).unwrap_or(minutes)),
            resets_at: value["resetsAtMs"].as_i64().filter(|at| *at > 0).map(|at| at / 1000),
            resets_text: None,
        })
    };
    let limits: Vec<_> =
        [limit("5h", &usage["window"], WINDOW_MINUTES), limit("7d", &usage["weekly"], WEEK_MINUTES)].into_iter().flatten().collect();
    (!limits.is_empty()).then_some(limits)
}

/// The limits of the account `env` signs in, or `None` when they can't be read.
pub async fn read_account_usage(cwd: &Path, binary: Option<&PathBuf>, env: &BTreeMap<String, String>) -> Option<Vec<UsageLimit>> {
    let context = ProbeContext { binary: binary.cloned(), cwd: Some(cwd.to_path_buf()), env: env.clone() };
    match allowance(&context).await {
        Allowance::SignedIn { limits, .. } => Some(limits),
        Allowance::SignedOut | Allowance::Unknown => None,
    }
}

/// `$XDG_CONFIG_HOME/muse`, else `~/.config/muse`: settings, skills and the login.
pub fn config_dir(env: &BTreeMap<String, String>, home: Option<&Path>) -> Option<PathBuf> {
    let set = |key: &str| match env.get(key) {
        Some(value) => Some(value.clone()),
        None => std::env::var(key).ok(),
    };
    let configured = set("XDG_CONFIG_HOME").filter(|value| !value.is_empty()).map(PathBuf::from);
    Some(configured.or_else(|| home.map(|home| home.join(".config")))?.join("muse"))
}

/// Who Muse is signed in as. The command says whether; the login file is read only for the email it records.
pub async fn identity(context: &ProbeContext, home: Option<&Path>) -> (AccountStatus, Option<AccountIdentity>) {
    let named = |email: Option<String>, api_key: bool| {
        (AccountStatus::SignedIn, Some(AccountIdentity { email, plan: api_key.then(|| "API key".into()), organization: None }))
    };
    match allowance(context).await {
        Allowance::SignedOut => (AccountStatus::SignedOut, None),
        Allowance::SignedIn { api_key: true, .. } => named(None, true),
        Allowance::SignedIn { .. } => {
            let email = config_dir(&context.env, home)
                .and_then(|dir| std::fs::read_to_string(dir.join("auth.json")).ok())
                .and_then(|text| login_email(&text));
            named(email, false)
        }
        Allowance::Unknown => (AccountStatus::Unknown, None),
    }
}

/// The email in Muse's login file. Only this field is looked at.
pub(super) fn login_email(text: &str) -> Option<String> {
    let value: Value = serde_json::from_str(text).ok()?;
    let meta = &value["providers"]["meta"];
    [&meta["user_email"], &meta["login"]["user_email"]].into_iter().find_map(self::text).filter(|email| email.contains('@'))
}

/// The models `model/list` answers. A signed-out Muse lists none.
pub(super) fn models(result: &Value) -> Vec<ProviderModel> {
    let mut models: Vec<ProviderModel> = Vec::new();
    for entry in result["models"].as_array().into_iter().flatten() {
        let Some(id) = text(&entry["modelId"]) else { continue };
        if models.iter().any(|model| model.id == id) {
            continue;
        }
        // `none` is refused by Meta's models, whatever the list says.
        let efforts: Vec<String> =
            entry["variants"].as_array().into_iter().flatten().filter_map(text).filter(|effort| effort != "none").collect();
        let label = text(&entry["displayLabel"]).unwrap_or_else(|| id.clone());
        let model = json!({
            "id": id,
            "display_name": if label == id { display_name(&id) } else { label },
            "description": text(&entry["description"]),
            "efforts": efforts,
            "efforts_reported": entry["variants"].is_array(),
            "default_effort": text(&entry["defaultReasoningEffort"]).filter(|effort| efforts.contains(effort)),
            "is_default": entry["isDefault"] == true,
        });
        match serde_json::from_value(model) {
            Ok(model) => models.push(model),
            Err(error) => tracing::warn!(%error, "skipped a Muse model that could not be read"),
        }
    }
    models
}

/// `muse-spark-1.3` as people read it: Muse Spark 1.3.
fn display_name(id: &str) -> String {
    let words = id.split('-').map(|word| {
        let mut letters = word.chars();
        letters.next().map(|first| first.to_uppercase().chain(letters).collect::<String>()).unwrap_or_default()
    });
    words.collect::<Vec<_>>().join(" ")
}

/// The model list and Muse's home, from a short read-only host. It opens no session.
pub(super) async fn catalog(bin: &Path, context: &ProbeContext, limit: Duration) -> Result<Vec<ProviderModel>> {
    let host = super::ReadHost::start(bin, context, &[], limit).await?;
    let listed = host.call("model/list", json!({})).await;
    host.close().await;
    listed.map(|result| models(&result))
}
