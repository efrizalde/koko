//! ACP agents (`acp.*`, `acp.agents.v1`): the registry browser, installs, local commands, keys and
//! removal. Each agent is one account of the `acp` harness (`ProviderAccount::acp`); threads run it
//! through `koko_drivers::acp_agent`, which gets the agent from the account's environment.
//!
//! - Keys (BYOK) are kept in the secret store as `acp.<instance>.<VAR>` and reach the agent's
//!   environment only at start, one environment per account. They never pass through chat.
//! - Every credential the account didn't set is emptied in the agent's environment, so it never
//!   inherits the daemon's (another account's, another agent's).
//! - Nothing updates by itself: the daily harness version check refreshes the registry, and Settings
//!   offers the newer version.

pub mod icons;
pub mod install;
pub mod registry;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail, ensure};
use koko_drivers::acp_agent::{AcpAgentDriver, Launch, Learned, probe::valid_env_name};
use koko_protocol::methods::*;
use koko_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use koko_protocol::*;

use crate::state::AppState;

/// The prefix of an agent's keys in the secret store.
const SECRET_PREFIX: &str = "acp.";

fn secret_name(instance: &str, variable: &str) -> String {
    format!("{SECRET_PREFIX}{instance}.{variable}")
}

fn learned_path(state: &AppState, instance: &str) -> PathBuf {
    state.paths.root.join("cache").join("acp-agents").join(format!("{instance}.json"))
}

/// Every credential variable a native harness reads: an ACP agent gets none of them from the daemon.
pub const INHERITED_CREDENTIALS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "CURSOR_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "OPENROUTER_API_KEY",
    "MISTRAL_API_KEY",
    "AI_GATEWAY_API_KEY",
    "CEREBRAS_API_KEY",
    "TOGETHER_API_KEY",
    "DEEPSEEK_API_KEY",
];

/// The launch an ACP account holds.
pub fn launch(instance: &str, account: &ProviderAccount) -> Option<Launch> {
    let agent = account.acp.as_ref()?;
    Some(Launch {
        instance: instance.to_owned(),
        name: account.name.clone(),
        program: agent.program.clone(),
        args: agent.args.clone(),
        registry_id: agent.registry_id.clone(),
    })
}

/// The environment of an ACP account's process (secrets still as references; the caller resolves them).
pub fn environment(base: &BTreeMap<String, String>, instance: &str, account: &ProviderAccount) -> Result<BTreeMap<String, String>> {
    let launch = launch(instance, account).ok_or_else(|| anyhow!("This ACP agent has no command. Remove it and add it again."))?;
    let agent = account.acp.as_ref().expect("checked by launch");
    let mut env = base.clone();
    env.extend(koko_drivers::acp_agent::agent_environment(&launch, &agent.env, INHERITED_CREDENTIALS));
    Ok(env)
}

/// Check an ACP account as saved.
pub fn validate(account: &ProviderAccount) -> Result<()> {
    let agent = account.acp.as_ref().context("Every ACP agent needs a command. Remove it and add it again.")?;
    ensure!(!agent.program.trim().is_empty() && agent.program.len() <= 4096, "Enter the agent's program.");
    ensure!(agent.args.len() <= 64 && agent.args.iter().all(|arg| arg.len() <= 4096), "Use up to 64 arguments.");
    ensure!(agent.env.len() <= 64, "Use up to 64 environment variables.");
    for name in agent.env.keys() {
        ensure!(valid_env_name(name), "{name:?} isn't a valid environment variable name.");
    }
    if let Some(id) = &agent.registry_id {
        ensure!(registry::valid_id(id), "Invalid registry agent.");
    }
    Ok(())
}

fn acp_settings(state: &AppState) -> ProviderSettings {
    state.settings.get().providers.get(&ProviderKind::Acp).cloned().unwrap_or_default()
}

fn has_uv() -> bool {
    install::has_uv()
}

// ---- the registry ----

pub async fn registry_list(state: &AppState, params: AcpRegistryListParams) -> Result<AcpRegistryList> {
    let (cached, error) = registry::load(&state.paths.root, params.force_refresh).await;
    let platform = registry::platform();
    let uv = has_uv();
    let agents = cached
        .as_ref()
        .map(|cached| {
            let all = &cached.registry.agents;
            all.iter().filter_map(|entry| registry::listing(entry, all, &platform, uv)).collect()
        })
        .unwrap_or_default();
    let problem = error.map(|error| {
        Problem::new(ProblemKind::Offline, format!("{error:#}"))
            .with_subject("acp_registry")
            .with_copy(
                if cached.is_some() { "Showing the registry from your last visit" } else { "Couldn't reach the ACP registry" },
                "Check your internet connection, then try again.",
            )
            .with_action(ProblemAction::retry("Try again"))
    });
    Ok(AcpRegistryList { agents, platform, fetched_at: cached.map(|cached| cached.fetched_at), problem })
}

/// Fetch the registry again when the harness version check runs, so Settings can offer newer versions. `force` fetches it
/// however fresh the saved copy is.
pub async fn refresh_registry(state: &AppState, force: bool) {
    if !acp_settings(state).accounts.values().any(|account| account.acp.as_ref().is_some_and(|agent| agent.registry_id.is_some())) {
        return;
    }
    let (_, error) = registry::load(&state.paths.root, force).await;
    if let Some(error) = error {
        tracing::debug!(target: "koko::acp", %error, "could not refresh the ACP registry");
    }
}

fn registry_entry(state: &AppState, id: &str) -> Option<registry::Entry> {
    registry::read_cache(&state.paths.root)?.registry.agents.into_iter().find(|entry| entry.id == id)
}

// ---- installed agents ----

/// Whether `agent` requires an API key that has not been configured yet (and offers no other sign-in).
pub fn needed_key(agent: &AcpAgent, capabilities: Option<&AcpAgentCapabilities>) -> bool {
    let Some(capabilities) = capabilities else { return false };
    let methods = &capabilities.auth_methods;
    let keys: Vec<&AcpAuthEnvVar> =
        methods.iter().filter(|method| method.kind == AcpAuthKind::EnvVar).flat_map(|method| method.env.iter()).collect();
    if keys.is_empty() || methods.iter().any(|method| method.kind != AcpAuthKind::EnvVar) {
        return false;
    }
    !keys.iter().any(|key| key.set || agent.env.get(&key.name).is_some_and(|value| !value.is_empty()))
}

/// Fast non-spawning identity state for an ACP agent, from saved credentials and learned state.
pub fn cached_identity(state: &AppState, instance: &str) -> Option<AccountStatus> {
    let account = acp_settings(state).accounts.get(instance).cloned()?;
    let agent = account.acp?;
    let learned = Learned::read(&learned_path(state, instance));
    if needed_key(&agent, learned.capabilities.as_ref()) {
        return Some(AccountStatus::NeedsSignIn);
    }
    if learned.signed_out {
        return Some(AccountStatus::SignedOut);
    }
    None
}

/// Probe an ACP agent's readiness without opening a session.
pub async fn probe_identity(
    state: &AppState,
    instance: &str,
    context: &koko_drivers::ProbeContext,
    force: bool,
) -> (AccountStatus, Option<AccountIdentity>) {
    let Some(account) = acp_settings(state).accounts.get(instance).cloned() else {
        return (AccountStatus::Unknown, None);
    };
    let Some(agent) = account.acp.clone() else {
        return (AccountStatus::Unknown, None);
    };
    let learned = Learned::read(&learned_path(state, instance));
    if needed_key(&agent, learned.capabilities.as_ref()) {
        return (AccountStatus::NeedsSignIn, None);
    }
    if learned.signed_out {
        return (AccountStatus::SignedOut, None);
    }
    if learned.capabilities.is_none() || force {
        let Some(launch) = launch(instance, &account) else {
            return (AccountStatus::Unknown, None);
        };
        let driver = AcpAgentDriver::new(Some(&state.paths.root.join("cache")));
        match driver.probe_capabilities(&launch, context).await {
            Ok(capabilities) => {
                if needed_key(&agent, Some(&capabilities)) {
                    return (AccountStatus::NeedsSignIn, None);
                }
            }
            Err(error) => {
                if koko_drivers::failure::is_signed_out(ProviderKind::Acp, &error.to_string()) {
                    return (AccountStatus::SignedOut, None);
                }
            }
        }
    }
    (AccountStatus::Unknown, None)
}

fn summary(state: &AppState, instance: &str, account: &ProviderAccount, problem: Option<Problem>) -> AcpAgentSummary {
    let agent = account.acp.clone().unwrap_or_default();
    let mut learned = Learned::read(&learned_path(state, instance));
    if let Some(capabilities) = learned.capabilities.as_mut() {
        for method in &mut capabilities.auth_methods {
            for var in &mut method.env {
                var.set = agent.env.get(&var.name).is_some_and(|value| !value.is_empty());
            }
        }
    }
    let problem = problem.or_else(|| {
        if let Some(launch) = launch(instance, account)
            && let Err(error @ koko_drivers::DriverError::BinaryNotFound(_)) =
                launch.resolve_program(agent.env.get("PATH").map(String::as_str))
        {
            return Some(probe_problem(&account.name, &error));
        }
        if learned.signed_out {
            return Some(
                Problem::new(ProblemKind::SignedOut, "The agent asked to sign in.")
                    .with_subject("acp")
                    .with_copy(format!("Sign in to {}", account.name), "Add its key or sign in below, then check again."),
            );
        }
        None
    });
    let latest_version = agent
        .registry_id
        .as_deref()
        .and_then(|id| registry_entry(state, id))
        .map(|entry| entry.version)
        .filter(|latest| agent.version.as_deref().is_some_and(|installed| newer(latest, installed)));
    AcpAgentSummary {
        instance: instance.to_owned(),
        name: account.name.clone(),
        agent,
        latest_version,
        capabilities: learned.capabilities,
        problem,
        permission_modes: koko_drivers::acp_agent::policy::offered_modes(&learned.modes),
    }
}

/// Whether `latest` is a newer version than `installed`. The numeric core compares part by part,
/// missing parts read as zero, build metadata after `+` never counts, and a prerelease after `-`
/// ranks below the same core without one.
fn newer(latest: &str, installed: &str) -> bool {
    fn split(v: &str) -> (&str, Option<&str>) {
        let v = v.split('+').next().unwrap_or_default();
        match v.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (v, None),
        }
    }
    let (latest_core, latest_pre) = split(latest);
    let (installed_core, installed_pre) = split(installed);
    let core = |v: &str| v.split('.').map(|part| part.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (latest_core, installed_core) = (core(latest_core), core(installed_core));
    let len = latest_core.len().max(installed_core.len());
    for i in 0..len {
        let (a, b) = (latest_core.get(i).copied().unwrap_or(0), installed_core.get(i).copied().unwrap_or(0));
        if a != b {
            return a > b;
        }
    }
    match (latest_pre, installed_pre) {
        (None, Some(_)) => true,
        (Some(_), None) | (None, None) => false,
        (Some(a), Some(b)) => {
            // Prerelease identifiers compare in order: numbers numerically and below words,
            // words in plain order, and a shorter list below a longer one it prefixes.
            let mut a = a.split('.');
            let mut b = b.split('.');
            loop {
                match (a.next(), b.next()) {
                    (None, _) => return false,
                    (Some(_), None) => return true,
                    (Some(x), Some(y)) if x != y => {
                        return match (x.parse::<u64>(), y.parse::<u64>()) {
                            (Ok(x), Ok(y)) => x > y,
                            (Ok(_), Err(_)) => false,
                            (Err(_), Ok(_)) => true,
                            (Err(_), Err(_)) => x > y,
                        };
                    }
                    _ => {}
                }
            }
        }
    }
}

/// What a failed probe means, in words.
fn probe_problem(name: &str, error: &koko_drivers::DriverError) -> Problem {
    let detail = error.to_string();
    if let koko_drivers::DriverError::BinaryNotFound(program) = error {
        return Problem::new(ProblemKind::ToolMissing, detail).with_subject("acp").with_copy(
            format!("{name}'s program is missing"),
            format!("Koko can't find {program}. Install the agent again, or fix its command."),
        );
    }
    if koko_drivers::failure::is_signed_out(ProviderKind::Acp, &detail) {
        return Problem::new(ProblemKind::SignedOut, detail)
            .with_subject("acp")
            .with_copy(format!("Sign in to {name}"), "Add its key or sign in below, then check again.");
    }
    Problem::new(ProblemKind::Internal, detail)
        .with_subject("acp")
        .with_copy(format!("{name} didn't start"), "Check its command, then try again.")
        .with_action(ProblemAction::retry("Check again"))
}

async fn probe(state: &AppState, instance: &str, account: &ProviderAccount) -> Option<Problem> {
    let launch = launch(instance, account)?;
    let context = match crate::provider_accounts::context(state, &ProviderInstance { kind: ProviderKind::Acp, instance: instance.into() }) {
        Ok(context) => context,
        Err(error) => return Some(Problem::new(ProblemKind::Internal, format!("{error:#}")).with_subject("acp")),
    };
    let driver = AcpAgentDriver::new(Some(&state.paths.root.join("cache")));
    driver.probe_capabilities(&launch, &context).await.err().map(|error| probe_problem(&account.name, &error))
}

pub async fn agents_list(state: &AppState, params: AcpAgentsListParams) -> Result<AcpAgentsList> {
    let accounts = acp_settings(state).accounts;
    let probes = accounts.iter().map(|(instance, account)| async move {
        let problem = if params.probe { probe(state, instance, account).await } else { None };
        summary(state, instance, account, problem)
    });
    let mut agents = futures::future::join_all(probes).await;
    agents.sort_by_key(|agent| agent.name.to_lowercase());
    Ok(AcpAgentsList { agents })
}

fn account_of(state: &AppState, instance: &str) -> Result<ProviderAccount> {
    acp_settings(state).accounts.get(instance).cloned().ok_or_else(|| anyhow!("That agent was removed. Refresh Settings → Agents."))
}

/// Save a new ACP account and return its instance.
fn create_account(state: &AppState, name: &str, agent: AcpAgent) -> Result<String> {
    let name = name.trim();
    ensure!(!name.is_empty() && name.len() <= 120, "Enter a name up to 120 characters.");
    let instance = uuid::Uuid::now_v7().to_string();
    let directory = state.settings.dir().join("accounts").join(ProviderKind::Acp.as_str()).join(&instance);
    std::fs::create_dir_all(&directory)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))?;
    }
    let account = ProviderAccount {
        name: name.to_owned(),
        directory: directory.to_string_lossy().into_owned(),
        acp: Some(agent),
        ..Default::default()
    };
    validate(&account)?;
    let saved = state.settings.update_with(|current, _| {
        let mut settings = current.clone();
        let provider = settings.providers.entry(ProviderKind::Acp).or_default();
        let color = crate::provider_accounts::next_color(provider);
        provider.accounts.insert(instance.clone(), ProviderAccount { color: Some(color), ..account.clone() });
        Ok(Some((settings, ())))
    });
    if let Err(error) = saved {
        let _ = std::fs::remove_dir_all(&directory);
        return Err(error);
    }
    Ok(instance)
}

fn update_account(state: &AppState, instance: &str, change: impl FnOnce(&mut ProviderAccount) -> Result<()>) -> Result<ProviderAccount> {
    let mut updated = None;
    state.settings.update_with(|current, _| {
        let mut settings = current.clone();
        let account = settings
            .providers
            .get_mut(&ProviderKind::Acp)
            .and_then(|provider| provider.accounts.get_mut(instance))
            .ok_or_else(|| anyhow!("That agent was removed. Refresh Settings → Agents."))?;
        change(account)?;
        validate(account)?;
        updated = Some(account.clone());
        Ok(Some((settings, ())))
    })?;
    updated.context("the agent was not saved")
}

/// The program as the user typed it, made absolute when it is found (a name stays a name otherwise).
fn resolve_program(program: &str) -> Result<String> {
    let program = program.trim();
    ensure!(!program.is_empty(), "Enter the agent's program.");
    let path = Path::new(program);
    if path.is_absolute() {
        ensure!(path.is_file(), "Koko can't find {program}. Check the path, then try again.");
        #[cfg(windows)]
        ensure!(
            !matches!(path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("cmd" | "bat")),
            "Choose the program itself: a .cmd or .bat file needs a shell, and Koko starts agents without one."
        );
        return Ok(program.to_owned());
    }
    which::which(program)
        .map(|found| found.to_string_lossy().into_owned())
        .map_err(|_| anyhow!("Koko can't find {program} on this computer's PATH. Enter its full path."))
}

/// The registry's arguments and environment for running `entry` from the user's own program.
fn override_launch(entry: &registry::Entry) -> (Vec<String>, BTreeMap<String, String>) {
    if let Some(binary) = registry::binary_for(entry, &registry::platform()) {
        return (binary.args.clone(), binary.env.clone());
    }
    let package = entry.distribution.npx.as_ref().or(entry.distribution.uvx.as_ref());
    package.map(|package| (package.args.clone(), package.env.clone())).unwrap_or_default()
}

async fn install_entry(state: &AppState, entry: &registry::Entry) -> Result<install::Installed> {
    let platform = registry::platform();
    match registry::install_plan(entry, &platform, has_uv()).map_err(|reason| anyhow!(reason))? {
        AcpInstallKind::Npm => install::install_npm(&state.paths.root, entry, None).await,
        AcpInstallKind::Uv => install::install_uv(&state.paths.root, entry).await,
        AcpInstallKind::Binary => install::install_binary(&state.paths.root, entry, &platform).await,
    }
}

pub async fn install(state: &AppState, params: AcpAgentsInstallParams) -> Result<AcpAgentSummary> {
    let (cached, error) = registry::load(&state.paths.root, false).await;
    let entry = cached.and_then(|cached| cached.registry.agents.into_iter().find(|entry| entry.id == params.registry_id)).ok_or_else(
        || match error {
            Some(error) => anyhow!("Couldn't reach the ACP registry: {error:#}"),
            None => anyhow!("The ACP registry no longer lists this agent."),
        },
    )?;
    ensure!(
        !registry::NATIVE.contains(&entry.id.as_str()),
        "Koko runs {} with its own driver. Choose it from the harness list.",
        entry.name
    );
    let agent = match params.program.as_deref() {
        Some(program) => {
            let (args, env) = override_launch(&entry);
            AcpAgent {
                source: AcpAgentSource::Override,
                registry_id: Some(entry.id.clone()),
                version: Some(entry.version.clone()),
                program: resolve_program(program)?,
                args,
                env,
            }
        }
        None => {
            let installed = install_entry(state, &entry).await?;
            AcpAgent {
                source: AcpAgentSource::Registry,
                registry_id: Some(entry.id.clone()),
                version: Some(entry.version.clone()),
                program: installed.program,
                args: installed.args,
                env: installed.env,
            }
        }
    };
    let instance = create_account(state, params.name.as_deref().unwrap_or(&entry.name), agent)?;
    finish(state, &instance).await
}

pub async fn add_local(state: &AppState, params: AcpAgentsAddLocalParams) -> Result<AcpAgentSummary> {
    let agent = AcpAgent {
        source: AcpAgentSource::Local,
        registry_id: None,
        version: None,
        program: resolve_program(&params.program)?,
        args: params.args,
        env: params.env.into_iter().filter(|(_, value)| !value.is_empty()).collect(),
    };
    let instance = create_account(state, &params.name, agent)?;
    finish(state, &instance).await
}

/// After a change: forget cached statuses, probe the agent once (`initialize` only), and report it.
async fn finish(state: &AppState, instance: &str) -> Result<AcpAgentSummary> {
    state.provider_catalogs.invalidate().await;
    let account = account_of(state, instance)?;
    let problem = probe(state, instance, &account).await;
    Ok(summary(state, instance, &account, problem))
}

pub async fn update(state: &AppState, params: AcpAgentsUpdateParams) -> Result<AcpAgentSummary> {
    let before = account_of(state, &params.instance)?;
    let agent = before.acp.clone().context("This agent has no command. Remove it and add it again.")?;
    let upgraded = if params.upgrade {
        let id = agent.registry_id.clone().context("Only agents from the registry have newer versions.")?;
        ensure!(agent.source == AcpAgentSource::Registry, "This agent runs your own program. Update that program instead.");
        let (cached, error) = registry::load(&state.paths.root, false).await;
        let entry =
            cached.and_then(|cached| cached.registry.agents.into_iter().find(|entry| entry.id == id)).ok_or_else(|| match error {
                Some(error) => anyhow!("Couldn't reach the ACP registry: {error:#}"),
                None => anyhow!("The ACP registry no longer lists this agent."),
            })?;
        Some((entry.version.clone(), install_entry(state, &entry).await?))
    } else {
        None
    };
    let program = match params.program.as_deref() {
        Some(program) => {
            ensure!(agent.source != AcpAgentSource::Registry, "A registry agent runs the program Koko installed.");
            Some(resolve_program(program)?)
        }
        None => None,
    };
    update_account(state, &params.instance, |account| {
        if let Some(name) = params.name.as_deref() {
            ensure!(!name.trim().is_empty() && name.len() <= 120, "Enter a name up to 120 characters.");
            account.name = name.trim().to_owned();
        }
        let agent = account.acp.as_mut().expect("checked above");
        if let Some(program) = program {
            agent.program = program;
        }
        if let Some(args) = params.args.clone() {
            ensure!(agent.source == AcpAgentSource::Local, "A registry agent keeps the registry's arguments.");
            agent.args = args;
        }
        for (key, value) in &params.env {
            ensure!(valid_env_name(key), "{key:?} isn't a valid environment variable name.");
            ensure!(
                agent.env.get(key).is_none_or(|old| crate::secret_store::parse_reference(old).is_none()),
                "{key} is a key: change it with its key field."
            );
            if value.is_empty() {
                agent.env.remove(key);
            } else {
                agent.env.insert(key.clone(), value.clone());
            }
        }
        if let Some((version, installed)) = &upgraded {
            agent.version = Some(version.clone());
            agent.program = installed.program.clone();
            agent.args = installed.args.clone();
            // The registry's own variables are replaced; the account's keys stay.
            agent.env.retain(|_, value| crate::secret_store::parse_reference(value).is_some());
            agent.env.extend(installed.env.clone());
        }
        Ok(())
    })?;
    if upgraded.is_some()
        && let (Some(id), Some(old)) = (agent.registry_id.as_deref(), agent.version.as_deref())
    {
        remove_unused_version(state, id, old);
    }
    Learned::set_signed_out(&learned_path(state, &params.instance), false);
    state.account_identities.invalidate(&ProviderInstance { kind: ProviderKind::Acp, instance: params.instance.clone() });
    finish(state, &params.instance).await
}

pub async fn set_secret(state: &AppState, params: AcpAgentsSetSecretParams) -> Result<AcpAgentSummary> {
    ensure!(valid_env_name(&params.name), "{:?} isn't a valid environment variable name.", params.name);
    account_of(state, &params.instance)?;
    let store = crate::secret_store::store_of(state).context("Koko's secret store isn't available on this computer")?;
    let name = secret_name(&params.instance, &params.name);
    if params.value.is_empty() {
        store.delete(&name)?;
    } else {
        ensure!(params.value.len() <= 16 * 1024, "That key is too long.");
        store.put(&name, &params.value, &crate::secret_store::SecretSource::Local)?;
    }
    let reference = crate::secret_store::reference(&name);
    update_account(state, &params.instance, |account| {
        let agent = account.acp.as_mut().expect("validated");
        if params.value.is_empty() {
            agent.env.remove(&params.name);
        } else {
            agent.env.insert(params.name.clone(), reference.clone());
        }
        Ok(())
    })?;
    Learned::set_signed_out(&learned_path(state, &params.instance), false);
    state.account_identities.invalidate(&ProviderInstance { kind: ProviderKind::Acp, instance: params.instance.clone() });
    finish(state, &params.instance).await
}

pub async fn remove(state: &AppState, params: AcpAgentsRemoveParams) -> Result<()> {
    let account = account_of(state, &params.instance)?;
    crate::provider_accounts::remove(state, ProviderInstance { kind: ProviderKind::Acp, instance: params.instance.clone() }).await?;
    if let Ok(store) = crate::secret_store::store_of(state) {
        let prefix = secret_name(&params.instance, "");
        for info in store.list().unwrap_or_default() {
            if info.name.starts_with(&prefix) {
                let _ = store.delete(&info.name);
            }
        }
    }
    let _ = std::fs::remove_file(learned_path(state, &params.instance));
    if let Some(agent) = &account.acp
        && agent.source == AcpAgentSource::Registry
        && let (Some(id), Some(version)) = (agent.registry_id.as_deref(), agent.version.as_deref())
    {
        remove_unused_version(state, id, version);
    }
    Ok(())
}

/// Remove an installed version once no account runs it.
fn remove_unused_version(state: &AppState, id: &str, version: &str) {
    let in_use = acp_settings(state).accounts.values().filter_map(|account| account.acp.as_ref()).any(|agent| {
        agent.source == AcpAgentSource::Registry && agent.registry_id.as_deref() == Some(id) && agent.version.as_deref() == Some(version)
    });
    if !in_use {
        install::remove_version(&state.paths.root, id, version);
    }
}

/// The command a `terminal` sign-in runs: the agent's own, with the method's arguments.
pub fn terminal_sign_in(state: &AppState, instance: &str) -> Result<Vec<String>> {
    let account = account_of(state, instance)?;
    let launch = launch(instance, &account).context("This agent has no command.")?;
    let learned = Learned::read(&learned_path(state, instance));
    let method = learned
        .capabilities
        .iter()
        .flat_map(|capabilities| capabilities.auth_methods.iter())
        .find(|method| method.kind == AcpAuthKind::Terminal)
        .ok_or_else(|| anyhow!("{} has no terminal sign-in. Add its key instead, or it signs in when a thread starts.", account.name))?;
    let program = launch.resolve_program(None).map_err(|_| anyhow!("Koko can't find {}'s program.", account.name))?;
    let mut command = vec![program.to_string_lossy().into_owned()];
    command.extend(launch.args);
    command.extend(method.args.iter().cloned());
    if command.len() > 1 + 128 {
        bail!("The sign-in command is too long.");
    }
    Learned::set_signed_out(&learned_path(state, instance), false);
    state.account_identities.invalidate(&ProviderInstance { kind: ProviderKind::Acp, instance: instance.to_owned() });
    Ok(command)
}

/// The `acp` harness as `providers.list` shows it: available once an agent is added; its accounts are the agents.
pub fn harness_status(state: &AppState) -> ProviderStatus {
    let accounts = acp_settings(state).accounts;
    ProviderStatus {
        kind: ProviderKind::Acp,
        display_name: ProviderKind::Acp.display_name().into(),
        available: !accounts.is_empty(),
        binary_path: None,
        version: None,
        unavailable_reason: accounts.is_empty().then(|| "Add an ACP agent in Settings → Agents.".into()),
        supported_permission_modes: PermissionMode::ALL.to_vec(),
        supports_fork: false,
        supports_model_switch: false,
        supports_effort_switch: false,
        supported_efforts: vec![],
        models: vec![],
        instances: accounts.keys().cloned().collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_by_their_numbers() {
        assert!(newer("1.10.0", "1.9.3"));
        assert!(!newer("1.2.0", "1.2.0"));
        assert!(!newer("0.9.0", "1.0.0"));
        assert!(!newer("1.2.0", "1.2"), "a trailing zero part is the same version");
        assert!(newer("1.2.1", "1.2"));
        assert!(!newer("1.0.0-alpha", "1.0.0"), "a prerelease is not newer than its release");
        assert!(newer("1.0.0", "1.0.0-alpha"));
        assert!(newer("1.0.0-alpha.1", "1.0.0-alpha"));
        assert!(newer("1.0.0-beta", "1.0.0-alpha.1"));
        assert!(!newer("1.0.0-alpha.beta", "1.0.0-beta"));
        assert!(!newer("1.0.0+build.2", "1.0.0+build.1"), "build metadata never counts");
    }

    #[test]
    fn needed_key_checks_env_only_auth_methods() {
        let caps = AcpAgentCapabilities {
            auth_methods: vec![AcpAuthMethod {
                id: "api_key".into(),
                name: "API key".into(),
                description: None,
                kind: AcpAuthKind::EnvVar,
                env: vec![AcpAuthEnvVar { name: "GEMINI_API_KEY".into(), label: None, secret: true, optional: false, set: false }],
                args: vec![],
            }],
            ..Default::default()
        };
        let mut agent = AcpAgent { source: AcpAgentSource::Local, program: "gemini".into(), ..Default::default() };
        assert!(needed_key(&agent, Some(&caps)));
        agent.env.insert("GEMINI_API_KEY".into(), "koko-secret:acp.g.GEMINI_API_KEY".into());
        assert!(!needed_key(&agent, Some(&caps)));
        // Terminal sign-in alongside env_var means the key isn't strictly required.
        let mut mixed = caps.clone();
        mixed.auth_methods.push(AcpAuthMethod {
            id: "login".into(),
            name: "Login".into(),
            description: None,
            kind: AcpAuthKind::Terminal,
            env: vec![],
            args: vec![],
        });
        agent.env.clear();
        assert!(!needed_key(&agent, Some(&mixed)));
    }
}
