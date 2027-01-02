//! Native account isolation. Default never changes the regular CLI's credentials.
use crate::state::AppState;
use anyhow::{Result, anyhow, ensure};
use koko_protocol::process::NoWindow;
use koko_protocol::{methods::*, *};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

/// Account color keys, in the order they are handed out. The protocol stores
/// the key so clients can adapt the color to the theme.
pub const ACCOUNT_COLORS: [&str; 6] = ["blue", "green", "purple", "pink", "teal", "amber"];

pub fn validate_color(color: &str) -> Result<()> {
    ensure!(ACCOUNT_COLORS.contains(&color), "Choose one of the account colors: {}.", ACCOUNT_COLORS.join(", "));
    Ok(())
}

/// The first color no other account of this agent uses, cycling once all are taken.
pub fn next_color(provider: &ProviderSettings) -> String {
    let used: Vec<&str> = provider.accounts.values().filter_map(|account| account.color.as_deref()).collect();
    ACCOUNT_COLORS
        .iter()
        .find(|color| !used.contains(color))
        .copied()
        .unwrap_or(ACCOUNT_COLORS[provider.accounts.len() % ACCOUNT_COLORS.len()])
        .to_string()
}

pub fn resolve(settings: &ProviderSettings, project: Option<&str>, explicit: Option<&str>) -> String {
    explicit
        .or_else(|| project.and_then(|path| settings.project_accounts.get(path).map(String::as_str)))
        .or(settings.default_account.as_deref())
        .unwrap_or("default")
        .to_string()
}

/// The environment a provider process gets. Credential values saved in the secret store
/// (`koko-secret:` references, design §9.3) are replaced by their values here, so this is the
/// result to spawn with, never to save or send to a client.
pub fn environment(settings: &ProviderSettings, kind: ProviderKind, instance: &str) -> Result<BTreeMap<String, String>> {
    let mut env = build_environment(settings, kind, instance)?;
    crate::secret_store::resolve_env(&mut env);
    Ok(env)
}

/// The same environment with secret references left unresolved: the form
/// that may be inspected (never spawned with) to decide how an account's
/// terminal command runs (`account_commands`).
pub fn unresolved_environment(settings: &ProviderSettings, kind: ProviderKind, instance: &str) -> Result<BTreeMap<String, String>> {
    build_environment(settings, kind, instance)
}

/// Environment variables that carry a provider's API credentials. A named native account
/// suppresses them, and the secret store keeps their values out of `settings.json`.
pub fn credential_keys(kind: ProviderKind) -> &'static [&'static str] {
    match kind {
        ProviderKind::ClaudeCode => &["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
        ProviderKind::Codex => &["OPENAI_API_KEY", "CODEX_API_KEY"],
        ProviderKind::Cursor => &["CURSOR_API_KEY"],
        ProviderKind::Antigravity => &["GEMINI_API_KEY"],
        ProviderKind::GrokBuild => &["CURSOR_API_KEY", "XAI_API_KEY", "CURSOR_AUTH_TOKEN", "GROK_AUTH", "GROK_CODE_XAI_API_KEY"],
        ProviderKind::Muse => &["META_API_KEY"],
        ProviderKind::Acp => crate::acp_agents::INHERITED_CREDENTIALS,
        ProviderKind::Pi | ProviderKind::Omp | ProviderKind::Opencode => &[
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "GROQ_API_KEY",
            "OPENROUTER_API_KEY",
            "MISTRAL_API_KEY",
            "XAI_API_KEY",
            "AI_GATEWAY_API_KEY",
            "CEREBRAS_API_KEY",
            "TOGETHER_API_KEY",
            "DEEPSEEK_API_KEY",
        ],
    }
}

fn build_environment(settings: &ProviderSettings, kind: ProviderKind, instance: &str) -> Result<BTreeMap<String, String>> {
    let mut env = settings.env.clone();
    if instance == "default" {
        // A key in the daemon's own environment is not one the person gave Koko, and Muse would bill it.
        if kind == ProviderKind::Muse {
            env.entry("META_API_KEY".into()).or_default();
        }
        return Ok(env);
    }
    let account = settings
        .accounts
        .get(instance)
        .ok_or_else(|| anyhow!("Account '{instance}' is unavailable. Choose another account in Settings."))?;
    // An ACP agent: its own command and variables, and none of the daemon's credentials.
    if kind == ProviderKind::Acp {
        return crate::acp_agents::environment(&env, instance, account);
    }
    let dir = PathBuf::from(&account.directory);
    ensure!(dir.is_absolute(), "Account directory must be absolute.");
    let path = |child: &str| dir.join(child).to_string_lossy().to_string();
    // A named native account must not be silently replaced by the regular
    // process/global provider API key. Empty overrides also suppress inherited
    // keys for native probes and PTY sign-in without altering the user's shell.
    let credentials = credential_keys(kind);
    for key in credentials {
        env.insert((*key).into(), String::new());
    }
    match kind {
        ProviderKind::ClaudeCode => {
            env.insert("CLAUDE_CONFIG_DIR".into(), account.directory.clone());
        }
        ProviderKind::Codex => {
            env.insert("CODEX_HOME".into(), account.directory.clone());
            // Conversations live in Codex's databases as well as its session files: every account
            // opens the terminal login's, so a thread resumes natively after a switch. The login stays
            // in this account's `auth.json` (`provider_assets`).
            if let Some(sqlite) = crate::provider_assets::codex_shared_sqlite_home(settings) {
                env.entry("CODEX_SQLITE_HOME".into()).or_insert_with(|| sqlite.to_string_lossy().into_owned());
            }
        }
        ProviderKind::Cursor => {
            env.insert("KOKO_CURSOR_AUTH_FILE".into(), path("auth.json"));
            env.insert("KOKO_CURSOR_STATE_DIR".into(), path("sessions"));
        }
        ProviderKind::Pi => {
            env.insert("PI_CODING_AGENT_DIR".into(), account.directory.clone());
        }
        ProviderKind::Omp => {
            env.insert("PI_CODING_AGENT_DIR".into(), account.directory.clone());
            // Native named profiles ignore PI_CODING_AGENT_DIR. Select the
            // default profile inside this account root to keep credentials isolated.
            env.insert("OMP_PROFILE".into(), String::new());
        }
        ProviderKind::Opencode => {
            env.insert("XDG_DATA_HOME".into(), path("data"));
            env.insert("XDG_CONFIG_HOME".into(), path("config"));
            env.insert("XDG_STATE_HOME".into(), path("state"));
            env.insert("XDG_CACHE_HOME".into(), path("cache"));
        }
        // The account folder is `agy`'s home for this account: its profile is `<folder>/.gemini`
        // (`koko_drivers::antigravity::account`). The login stays a file there, out of the keyring.
        ProviderKind::Antigravity => {
            use koko_drivers::antigravity::account;
            env.insert(account::HOME_ENV.into(), account.directory.clone());
            account::file_storage_env(&mut env);
        }
        // `grok` keeps its login, settings and conversations in its home.
        ProviderKind::GrokBuild => {
            env.insert("GROK_HOME".into(), account.directory.clone());
        }
        // Muse keeps its login beside its settings, in the config folder. Conversations are in its data
        // folder, which accounts share, so a chat continues on another account.
        ProviderKind::Muse => {
            env.insert("XDG_CONFIG_HOME".into(), path("config"));
        }
        ProviderKind::Acp => unreachable!("handled above"),
    }
    Ok(env)
}

pub fn validate(settings: &Settings) -> Result<()> {
    for (kind, provider) in &settings.providers {
        for (id, account) in &provider.accounts {
            validate_account(*kind, id, account)?;
        }
        for id in provider.default_account.iter().chain(provider.project_accounts.values()) {
            build_environment(provider, *kind, id)?;
        }
    }
    Ok(())
}

/// One account record's own rules, apart from the references to it (`validate`). Also used when
/// settings load, to set aside a single unreadable record instead of refusing the file (#422).
pub fn validate_account(kind: ProviderKind, id: &str, account: &ProviderAccount) -> Result<()> {
    ensure!(
        id != "default" && !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
        "Invalid account identity."
    );
    ensure!(!account.name.trim().is_empty() && account.name.len() <= 120, "Enter an account name up to 120 characters.");
    ensure!(PathBuf::from(&account.directory).is_absolute(), "{} account directory must be absolute.", kind.display_name());
    if let Some(color) = &account.color {
        validate_color(color)?;
    }
    if kind == ProviderKind::Acp {
        crate::acp_agents::validate(account)?;
    }
    Ok(())
}

pub fn create(state: &AppState, params: AccountsCreateParams) -> Result<ProviderInstance> {
    ensure!(params.kind != ProviderKind::Acp, "Add ACP agents in Settings → Agents.");
    ensure!(!params.name.trim().is_empty() && params.name.len() <= 120, "Enter an account name up to 120 characters.");
    let id = uuid::Uuid::now_v7().to_string();
    let directory = match params.directory {
        Some(directory) => {
            let path = PathBuf::from(directory);
            ensure!(path.is_absolute() && path.is_dir(), "Choose an existing absolute account directory.");
            path.canonicalize()?
        }
        None => state.settings.dir().join("accounts").join(params.kind.as_str()).join(&id),
    };
    ensure!(
        !state
            .settings
            .get()
            .providers
            .get(&params.kind)
            .is_some_and(|provider| provider.accounts.values().any(|account| std::path::Path::new(&account.directory) == directory)),
        "This directory is already registered. Choose its existing account."
    );
    let created = !directory.exists();
    if created {
        std::fs::create_dir_all(&directory)?;
    }
    #[cfg(unix)]
    if created {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))?;
    }
    // Only the new account is added, to the settings as saved at the write (#378).
    let saved = state.settings.update_with(|current, _| {
        let mut settings = current.clone();
        let provider = settings.providers.entry(params.kind).or_default();
        ensure!(
            !provider.accounts.values().any(|account| std::path::Path::new(&account.directory) == directory),
            "This directory is already registered. Choose its existing account."
        );
        let color = next_color(provider);
        provider.accounts.insert(
            id.clone(),
            ProviderAccount {
                name: params.name.trim().into(),
                directory: directory.to_string_lossy().into_owned(),
                color: Some(color),
                ..Default::default()
            },
        );
        crate::provider_assets::prepare(provider, params.kind)?;
        Ok(Some((settings, ())))
    });
    if let Err(error) = saved {
        if created {
            let _ = std::fs::remove_dir(&directory);
        }
        return Err(error);
    }
    Ok(ProviderInstance { kind: params.kind, instance: id })
}

pub fn context(state: &AppState, instance: &ProviderInstance) -> Result<koko_drivers::ProbeContext> {
    let settings = state.settings.get();
    let provider = settings.providers.get(&instance.kind).cloned().unwrap_or_default();
    crate::provider_assets::prepare(&provider, instance.kind)?;
    Ok(koko_drivers::ProbeContext {
        binary: provider.binary.clone().map(Into::into),
        cwd: Some(state.settings.dir().into()),
        env: environment(&provider, instance.kind, &instance.instance)?,
    })
}

pub fn sign_in(state: &AppState, instance: ProviderInstance) -> Result<TerminalInfo> {
    ensure!(instance.instance != "default", "The default uses your regular CLI login. Create a named account to sign in separately.");
    let context = context(state, &instance)?;
    let mut terminal_env = context.env.clone();
    terminal_env.remove(koko_drivers::acp_agent::LAUNCH_ENV);
    let command = if instance.kind == ProviderKind::Acp {
        // The agent's own `terminal` sign-in; it reconnects (a new session) and reads the new login.
        crate::acp_agents::terminal_sign_in(state, &instance.instance)?
    } else if instance.kind == ProviderKind::Cursor {
        let command = koko_drivers::cursor::login_command(&context)?;
        let raw = command.as_std();
        for (key, value) in raw.get_envs() {
            if let Some(value) = value {
                terminal_env.insert(key.to_string_lossy().into_owned(), value.to_string_lossy().into_owned());
            }
        }
        std::iter::once(raw.get_program()).chain(raw.get_args()).map(|arg| arg.to_string_lossy().into_owned()).collect()
    } else {
        let binary = koko_drivers::binary::resolve(instance.kind, context.binary.as_ref())?;
        let args: &[&str] = match instance.kind {
            ProviderKind::ClaudeCode => &["auth", "login"],
            ProviderKind::Codex => &["login"],
            ProviderKind::Opencode => &["auth", "login"],
            // Interactive native /login selects the upstream provider.
            ProviderKind::Pi => &[],
            ProviderKind::Omp => &["auth-broker", "login"],
            ProviderKind::Cursor => unreachable!(),
            // `agy acp --login` prints Google's page and reads the code back.
            ProviderKind::Antigravity => &["acp", "--login"],
            ProviderKind::GrokBuild | ProviderKind::Muse => &["login"],
            ProviderKind::Acp => unreachable!(),
        };
        let mut args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        if instance.kind == ProviderKind::Antigravity {
            let profile = koko_drivers::antigravity::account::acp_args(&context.env);
            args.splice(1..1, profile.into_iter().map(|arg| arg.to_string_lossy().into_owned()));
        }
        std::iter::once(binary.to_string_lossy().into_owned()).chain(args).collect()
    };
    // Pi signs in inside its interactive session, which stays open after
    // `/login`: the credentials file it writes is the completion signal.
    let pi_auth = (instance.kind == ProviderKind::Pi)
        .then(|| terminal_env.get("PI_CODING_AGENT_DIR").map(|dir| PathBuf::from(dir).join("auth.json")))
        .flatten();
    let pi_auth_before = pi_auth.as_deref().and_then(auth_file_mark);
    let terminal = state.terminals.create_sign_in_with_env(
        None,
        state.settings.dir().to_string_lossy().into_owned(),
        100,
        30,
        command,
        &terminal_env,
    )?;
    if instance.kind == ProviderKind::Pi {
        terminal.write(b"/login\r")?;
    }
    match pi_auth {
        Some(auth) => watch_pi_sign_in(state, instance, terminal.clone(), auth, pi_auth_before),
        None if instance.kind != ProviderKind::Pi => watch_terminal_sign_in(state, instance, terminal.clone()),
        None => {}
    }
    Ok(terminal.info())
}

/// A terminal sign-in writes new credentials from its own process and exits. A running
/// agent process may never re-read them, so a successful exit marks the account: the
/// next chat starts a fresh process, while live chats keep the old one for their
/// background work. No authenticate request is sent for the terminal method. A failed
/// or cancelled sign-in changes nothing.
fn watch_terminal_sign_in(state: &AppState, instance: ProviderInstance, terminal: std::sync::Arc<crate::terminal::Terminal>) {
    let state = state.clone();
    tokio::spawn(async move {
        let (mut output, _) = terminal.subscribe_output(false);
        let code = loop {
            if !terminal.info().alive {
                break terminal.info().exit_code;
            }
            match output.recv().await {
                Ok(event) => {
                    if let crate::terminal::TerminalEvent::Exited(code) = &*event {
                        break *code;
                    }
                }
                Err(_) => {
                    if !terminal.info().alive {
                        break terminal.info().exit_code;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        };
        if code == Some(0) {
            state.orchestrator.note_terminal_sign_in(&instance);
            state.account_identities.invalidate(&instance);
            state.provider_catalogs.invalidate().await;
        }
    });
}

/// Size and modification time of a credentials file, never its contents.
type AuthFileMark = (u64, std::time::SystemTime);

fn auth_file_mark(path: &Path) -> Option<AuthFileMark> {
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.len(), metadata.modified().ok()?))
}

/// A sign-in landed when the credentials file appears or changes and is not
/// empty. An untouched or emptied file is a failed or cancelled sign-in.
fn auth_file_signed_in(before: Option<AuthFileMark>, after: Option<AuthFileMark>) -> bool {
    after.is_some_and(|(len, _)| len > 0) && after != before
}

#[derive(Debug, PartialEq, Eq)]
enum PiSignInPoll {
    SignedIn,
    KeepWatching,
    Stop,
}

/// The file is checked before the terminal: `/login` can write `auth.json`
/// and the terminal can close inside one poll interval, and that final
/// write still counts.
fn pi_sign_in_poll(before: Option<AuthFileMark>, after: Option<AuthFileMark>, terminal_alive: bool) -> PiSignInPoll {
    if auth_file_signed_in(before, after) {
        PiSignInPoll::SignedIn
    } else if terminal_alive {
        PiSignInPoll::KeepWatching
    } else {
        PiSignInPoll::Stop
    }
}

/// Pi's `/login` writes `auth.json` and keeps its session open, so watch the
/// file while the terminal lives instead of waiting for an exit that says
/// nothing. Marking the account makes the next chat start a fresh process
/// that reads the new credentials; live chats keep the old one.
fn watch_pi_sign_in(
    state: &AppState,
    instance: ProviderInstance,
    terminal: std::sync::Arc<crate::terminal::Terminal>,
    auth: PathBuf,
    before: Option<AuthFileMark>,
) {
    let state = state.clone();
    tokio::spawn(async move {
        loop {
            match pi_sign_in_poll(before, auth_file_mark(&auth), terminal.info().alive) {
                PiSignInPoll::SignedIn => {
                    state.orchestrator.note_terminal_sign_in(&instance);
                    state.account_identities.invalidate(&instance);
                    state.provider_catalogs.invalidate().await;
                    return;
                }
                PiSignInPoll::Stop => return,
                PiSignInPoll::KeepWatching => tokio::time::sleep(std::time::Duration::from_millis(500)).await,
            }
        }
    });
}

/// Whether Koko created this folder, so removing the account may delete it.
fn is_managed(data_dir: &Path, directory: &str) -> bool {
    let root = data_dir.join("accounts");
    let root = root.canonicalize().unwrap_or(root);
    let directory = PathBuf::from(directory);
    let directory = directory.canonicalize().unwrap_or(directory);
    // A path that could not be resolved keeps its `..` parts, and `starts_with` compares
    // components, so `accounts/../elsewhere` would otherwise count as inside the root.
    if directory.components().any(|part| matches!(part, std::path::Component::ParentDir)) {
        return false;
    }
    directory.starts_with(&root) && directory != root
}

const CLI_ACCOUNT: &str = "CLI account";

fn summarize(
    state: &AppState,
    settings: &Settings,
    kind: ProviderKind,
    instance: &str,
    probed: crate::account_identity::Readiness,
) -> AccountSummary {
    let provider = settings.providers.get(&kind).cloned().unwrap_or_default();
    let account = provider.accounts.get(instance);
    let crate::account_identity::Readiness { status, identity: probed_identity, checked_at, identity_unconfirmed } = probed;
    let mut identity = probed_identity;
    // A signed-out or unreadable account still shows the identity it last had,
    // unless the status is held after a transient probe failure (#478): then
    // the label that probe could not confirm stays dropped.
    if identity.is_none()
        && !identity_unconfirmed
        && let Some(account) = account
        && (account.email.is_some() || account.plan.is_some())
    {
        identity = Some(AccountIdentity { email: account.email.clone(), plan: account.plan.clone(), organization: None });
    }
    // A signed-out terminal login (or a Claude login read without running it, #107) still shows the email
    // it was last seen with, so it stays on its account's row.
    if instance == "default"
        && !identity_unconfirmed
        && identity.as_ref().is_none_or(|identity| identity.email.is_none())
        && let Some(email) = crate::accounts_shared::terminal_email(&state.store, kind)
    {
        identity.get_or_insert_with(AccountIdentity::default).email = Some(email);
    }
    let named = account.is_some();
    let key = identity
        .as_ref()
        .and_then(|identity| identity.email.as_deref())
        .filter(|_| crate::accounts_shared::has_identity(kind))
        .map(|email| crate::accounts_shared::key(kind, email));
    // Name and colour belong to the account, the same on every machine.
    let profile = key.as_ref().and_then(|key| settings.accounts_shared.profiles.get(key));
    AccountSummary {
        provider: ProviderInstance { kind, instance: instance.to_string() },
        name: profile
            .map(|profile| profile.name.clone())
            .or_else(|| account.map(|account| account.name.clone()))
            .unwrap_or_else(|| CLI_ACCOUNT.to_string()),
        color: profile.and_then(|profile| profile.color.clone()).or_else(|| account.and_then(|account| account.color.clone())),
        identity,
        status,
        is_default: resolve(&provider, None, None) == instance,
        projects: provider.project_accounts.iter().filter(|(_, id)| id.as_str() == instance).map(|(path, _)| path.clone()).collect(),
        directory: account.map(|account| account.directory.clone()),
        managed: account.is_some_and(|account| is_managed(state.settings.dir(), &account.directory)),
        can_sign_out: named
            && matches!(status, AccountStatus::SignedIn | AccountStatus::NeedsSignIn)
            && crate::accounts_shared::has_identity(kind),
        broker: None,
        key,
        terminal: instance == "default",
        checked_at,
    }
}

/// An account that signs in through the login broker is signed in as far as this machine is concerned
/// while the broker answers; the harness' own probe (an empty folder) says nothing about it.
fn through_broker(state: &AppState, summary: &mut AccountSummary) {
    let Some(view) =
        state.orchestrator.login_broker().and_then(|broker| broker.account_view(summary.provider.kind, &summary.provider.instance))
    else {
        return;
    };
    summary.status = match view.state {
        BrokerLoginState::Borrowing | BrokerLoginState::Lending => AccountStatus::SignedIn,
        _ => AccountStatus::NeedsSignIn,
    };
    summary.can_sign_out = false;
    // A borrowed login's folder is empty here: its key is the lender's account's.
    if summary.key.is_none() && !view.machine_id.is_empty() {
        summary.key = crate::network::accounts_sync::lender_key(state, &view.machine_id, summary.provider.kind, &view.broker_account);
    }
    summary.broker = Some(view);
}

async fn summary_for(state: &AppState, kind: ProviderKind, instance: &str, refresh: bool) -> AccountSummary {
    let provider_instance = ProviderInstance { kind, instance: instance.to_string() };
    let probed = state.account_identities.probe_detailed(state, &provider_instance, refresh).await;
    let mut summary = summarize(state, &state.settings.get(), kind, instance, probed);
    through_broker(state, &mut summary);
    summary
}

/// Every account with its identity and sign-in state. Identity probes are
/// cached for five minutes; `refresh` bypasses the cache.
pub async fn list(state: &AppState, params: AccountsListParams) -> Result<AccountsListResult> {
    let settings = state.settings.get();
    // ACP agents once one is added: each is an account of `acp`, which has no terminal login of its own.
    let has_acp = settings.providers.get(&ProviderKind::Acp).is_some_and(|provider| !provider.accounts.is_empty());
    let kinds: Vec<ProviderKind> = params
        .kind
        .map(|kind| vec![kind])
        .unwrap_or_else(|| ProviderKind::ALL.into_iter().chain(has_acp.then_some(ProviderKind::Acp)).collect());
    let mut reads = Vec::new();
    for kind in kinds {
        let provider = settings.providers.get(&kind).cloned().unwrap_or_default();
        let default = (kind != ProviderKind::Acp).then(|| "default".to_string());
        let instances = default.into_iter().chain(provider.accounts.keys().cloned()).collect::<Vec<_>>();
        for instance in instances {
            reads.push(async move { summary_for(state, kind, &instance, params.refresh).await });
        }
    }
    let accounts = futures::future::join_all(reads).await;
    if params.kind.is_none() {
        // What the other machines see of this one (offers, "signed in on fedora").
        crate::network::accounts_sync::publish_holdings(state, &accounts);
    }
    let unfollowed_defaults = unfollowed_defaults(state, &state.settings.get(), params.kind);
    Ok(AccountsListResult { accounts, unfollowed_defaults })
}

/// The shared defaults this machine doesn't run new threads on, so a client can say so instead of this machine
/// silently running another account (#18).
pub fn unfollowed_defaults(state: &AppState, settings: &Settings, only: Option<ProviderKind>) -> Vec<UnfollowedDefault> {
    let terminal = crate::accounts_shared::terminal_emails(Some(&state.store));
    settings
        .accounts_shared
        .defaults
        .iter()
        .filter(|(kind, _)| only.is_none_or(|only| only == **kind))
        .filter_map(|(kind, key)| {
            let running_on = resolve(&settings.providers.get(kind).cloned().unwrap_or_default(), None, None);
            let here = crate::accounts_shared::instance_for_key(settings, &terminal, key);
            (here.as_deref() != Some(running_on.as_str())).then(|| UnfollowedDefault {
                kind: *kind,
                key: key.clone(),
                running_on,
                has_account: here.is_some(),
            })
        })
        .collect()
}

fn valid_name(name: &str) -> Result<String> {
    let name = name.trim();
    ensure!(!name.is_empty() && name.len() <= 120, "Enter a name up to 120 characters.");
    Ok(name.to_string())
}

pub async fn update(state: &AppState, params: AccountsUpdateParams) -> Result<AccountSummary> {
    ensure!(params.instance != "default", "The CLI account can't be renamed or colored.");
    let name = params.name.as_deref().map(valid_name).transpose()?;
    if let Some(color) = &params.color {
        validate_color(color)?;
    }
    // Only this account's name and colour, against the settings as saved at the write (#378).
    state.settings.update_with(|current, _| {
        let mut settings = current.clone();
        let account = settings
            .providers
            .get_mut(&params.kind)
            .and_then(|provider| provider.accounts.get_mut(&params.instance))
            .ok_or_else(|| anyhow!("That account no longer exists. Refresh Settings › Accounts."))?;
        if let Some(name) = name {
            account.name = name;
        }
        if let Some(color) = params.color {
            account.color = Some(color);
        }
        Ok(Some((settings, ())))
    })?;
    Ok(summary_for(state, params.kind, &params.instance, false).await)
}

/// Run the harness's own sign-out against the account's folder.
async fn harness_sign_out(state: &AppState, instance: &ProviderInstance) -> Result<()> {
    let mut context = context(state, instance)?;
    if instance.kind == ProviderKind::Cursor {
        context.binary = None;
        return koko_drivers::cursor::sign_out(&context).await.map_err(|error| anyhow!(koko_drivers::cursor::reason(error)));
    }
    if instance.kind == ProviderKind::Antigravity {
        // ACP's `logout` on the account's own profile, as `/logout` in agy (and T3 Code) does.
        let binary = koko_drivers::binary::resolve(instance.kind, context.binary.as_ref()).map_err(|error| anyhow!(error.to_string()))?;
        return koko_drivers::antigravity::account::sign_out(&binary, &context.env).await.map_err(|sentence| anyhow!(sentence));
    }
    let args = koko_drivers::account_auth::sign_out_args(instance.kind, None).ok_or_else(|| {
        anyhow!("{} can't sign out from Koko. Remove its credentials from the agent instead.", instance.kind.display_name())
    })?;
    let binary = koko_drivers::binary::resolve(instance.kind, context.binary.as_ref()).map_err(|error| anyhow!(error.to_string()))?;
    let mut command = tokio::process::Command::new(binary).no_window();
    koko_protocol::process::apply_spawn_env(&mut command, &context.env);
    command.args(args).stdin(std::process::Stdio::null()).kill_on_drop(true);
    if let Some(cwd) = &context.cwd {
        command.current_dir(cwd);
    }
    let output = tokio::time::timeout(std::time::Duration::from_secs(20), command.output())
        .await
        .map_err(|_| anyhow!("{} didn't finish signing out. Try again.", instance.kind.display_name()))??;
    if !output.status.success() {
        let text = String::from_utf8_lossy(&output.stderr);
        let line = text.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("it reported no reason");
        let line = koko_drivers::account_auth::redact(&koko_drivers::account_auth::strip_ansi(line));
        anyhow::bail!("{} couldn't sign out: {}", instance.kind.display_name(), line.chars().take(200).collect::<String>());
    }
    Ok(())
}

/// Record a sign-out Koko just did: the flag threads check, and the signed-out result in the identity cache.
/// After the summary's own probe, so a probe that still reads a stale credential doesn't clear it at once.
fn signed_out_now(state: &AppState, instance: &ProviderInstance, summary: &AccountSummary) -> Result<()> {
    state.orchestrator.mark_account_signed_out(instance, true)?;
    if let Ok(context) = context(state, instance) {
        let digest = crate::account_identity::context_digest(&context);
        state.account_identities.remember(instance, digest, (AccountStatus::SignedOut, summary.identity.clone()));
    }
    Ok(())
}

fn forget_account_caches(state: &AppState, instance: &ProviderInstance) {
    state.account_identities.invalidate(instance);
    state.orchestrator.usage().forget_account(instance.kind, &instance.instance);
}

/// Sign the terminal login out, after the user confirmed it on this machine. Koko never does it on its own.
async fn sign_out_terminal(state: &AppState, kind: ProviderKind) -> Result<AccountSummary> {
    let instance = ProviderInstance::default_for(kind);
    ensure!(
        crate::accounts_shared::has_identity(kind),
        "{} can't sign out from Koko. Sign out in your terminal instead.",
        kind.display_name()
    );
    // Signing out withdraws the account (#720): running turns stop like
    // a user stop, and work queued before now stays refused.
    state.orchestrator.revoke_account(&instance, "the terminal login was signed out").await;
    harness_sign_out(state, &instance).await.map_err(|error| anyhow!("Couldn't sign the terminal login out. {error}"))?;
    forget_account_caches(state, &instance);
    state.provider_catalogs.invalidate().await;
    let mut summary = summary_for(state, kind, "default", true).await;
    summary.status = AccountStatus::SignedOut;
    signed_out_now(state, &instance, &summary)?;
    Ok(summary)
}

pub async fn sign_out(state: &AppState, params: AccountsSignOutParams) -> Result<AccountSummary> {
    if params.instance == "default" {
        ensure!(
            params.confirm_terminal,
            "Signing out the terminal login also signs out your terminal on this machine. Confirm it, then sign out."
        );
        return sign_out_terminal(state, params.kind).await;
    }
    let instance = ProviderInstance { kind: params.kind, instance: params.instance };
    let name = state
        .settings
        .get()
        .providers
        .get(&instance.kind)
        .and_then(|provider| provider.accounts.get(&instance.instance))
        .map(|account| account.name.clone())
        .ok_or_else(|| anyhow!("That account no longer exists. Refresh Settings › Accounts."))?;
    // Signing out withdraws the account (#720): running turns stop like
    // a user stop, and work queued before now stays refused.
    state.orchestrator.revoke_account(&instance, "the account was signed out").await;
    harness_sign_out(state, &instance).await.map_err(|error| anyhow!("Couldn't sign {name} out. {error}"))?;
    forget_account_caches(&state.clone(), &instance);
    state.provider_catalogs.invalidate().await;
    let mut summary = summary_for(state, instance.kind, &instance.instance, true).await;
    // A harness that keeps a stale credential file still counts as signed out.
    summary.status = AccountStatus::SignedOut;
    summary.can_sign_out = false;
    signed_out_now(state, &instance, &summary)?;
    Ok(summary)
}

pub async fn remove(state: &AppState, instance: ProviderInstance) -> Result<()> {
    ensure!(instance.instance != "default", "The CLI account can't be removed.");
    let settings = state.settings.get();
    let account = settings
        .providers
        .get(&instance.kind)
        .and_then(|provider| provider.accounts.get(&instance.instance))
        .cloned()
        .ok_or_else(|| anyhow!("That account no longer exists. Refresh Settings › Accounts."))?;
    // Removing withdraws the account (#720): running turns stop like a
    // user stop before the folder goes, and work queued before now
    // stays refused. The thread keeps its history and can pick another
    // account.
    state.orchestrator.revoke_account(&instance, "the account was removed").await;
    let managed = is_managed(state.settings.dir(), &account.directory);
    if managed {
        // The harness may keep credentials outside the folder (macOS Keychain).
        let _ = harness_sign_out(state, &instance).await;
    }
    // Only this account and the local choices that pointed at it go, against the settings as saved at the write
    // (#378). Removing it here is no choice for the network: every other machine keeps the shared default and
    // project choices, and this one follows them where it can (#12).
    state.settings.update_with(|current, choice| {
        *choice = crate::settings::AccountChoice::LocalOnly;
        let mut next = current.clone();
        let Some(provider) = next.providers.get_mut(&instance.kind) else { return Ok(None) };
        provider.accounts.remove(&instance.instance);
        if provider.default_account.as_deref() == Some(instance.instance.as_str()) {
            provider.default_account = None;
        }
        provider.project_accounts.retain(|_, id| id != &instance.instance);
        Ok(Some((next, ())))
    })?;
    state.orchestrator.clear_account_overrides(&instance)?;
    if managed {
        remove_account_folder(instance.kind, Path::new(&account.directory));
    }
    forget_account_caches(state, &instance);
    state.provider_catalogs.invalidate().await;
    Ok(())
}

/// Links a removed Codex account keeps: Codex's shared database records each conversation's
/// file by the path it was written through (`<account>/sessions/…`), so those paths keep
/// resolving for the other accounts after this one is gone.
const CODEX_KEPT_LINKS: [&str; 2] = ["sessions", "archived_sessions"];

/// Delete a Koko-created account folder. Conversations are never in it (they are linked to the
/// shared store, and removing a link leaves its target); a Codex folder keeps its conversation links.
fn remove_account_folder(kind: ProviderKind, directory: &Path) {
    let keep = |name: &std::ffi::OsStr, metadata: &std::fs::Metadata| {
        kind == ProviderKind::Codex && metadata.file_type().is_symlink() && CODEX_KEPT_LINKS.iter().any(|kept| name == *kept)
    };
    let Ok(entries) = std::fs::read_dir(directory) else { return };
    let mut kept = false;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = std::fs::symlink_metadata(&path) else { continue };
        if keep(&entry.file_name(), &metadata) {
            kept = true;
            continue;
        }
        let removed = if metadata.file_type().is_symlink() {
            // A file link, a directory symlink or (Windows) a junction: only the link goes.
            std::fs::remove_file(&path).or_else(|_| std::fs::remove_dir(&path))
        } else if metadata.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        if let Err(error) = removed {
            tracing::warn!(path = %path.display(), %error, "could not remove part of a removed account's folder");
        }
    }
    if !kept {
        let _ = std::fs::remove_dir(directory);
    }
}

pub async fn catalog(state: &AppState, params: AccountsCatalogParams) -> Result<ProviderStatus> {
    let mut context = context(state, &params.provider)?;
    if let Some(project_id) = params.project_id {
        context.cwd = Some(state.store.project_get(project_id)?.ok_or_else(|| anyhow!("Project not found."))?.path.into());
    }
    let cache_key = serde_json::to_string(&(params.provider.clone(), &context.env, &context.cwd, &context.binary))?;
    let driver = state.drivers.get(params.provider.kind).ok_or_else(|| anyhow!("Harness is unavailable."))?;
    let mut statuses = state
        .provider_catalogs
        .account_catalog(cache_key, params.force_refresh, || async move {
            vec![if params.force_refresh {
                driver.probe_fresh_with_context(&context).await
            } else {
                driver.probe_with_context(&context).await
            }]
        })
        .await;
    let mut status = statuses.remove(0);
    let settings = state.settings.get();
    status.instances = if params.provider.kind == ProviderKind::Acp {
        settings.providers.get(&params.provider.kind).into_iter().flat_map(|p| p.accounts.keys().cloned()).collect()
    } else {
        std::iter::once("default".to_string())
            .chain(settings.providers.get(&params.provider.kind).into_iter().flat_map(|p| p.accounts.keys().cloned()))
            .collect()
    };
    Ok(status)
}

pub async fn usage(state: &AppState, instance: ProviderInstance) -> Result<ProviderUsage> {
    // A signed-out account has no limits to read, and reading them starts its harness for nothing
    // (Claude: a `claude -p` that fails each time).
    if state.orchestrator.account_marked_signed_out(&instance) {
        return Ok(ProviderUsage::default());
    }
    let context = context(state, &instance)?;
    let cwd = context.cwd.as_deref().unwrap();
    let limits = match instance.kind {
        ProviderKind::ClaudeCode => {
            koko_drivers::claude::read_account_usage(cwd, context.binary.as_ref(), &context.env).await.ok().map(|(limits, _)| limits)
        }
        ProviderKind::Codex => koko_drivers::codex::read_account_limits(cwd, context.binary.as_ref(), &context.env).await,
        ProviderKind::Cursor => koko_drivers::cursor::usage::read_account_usage(&context.env).await.map(|usage| usage.limits),
        ProviderKind::GrokBuild => {
            let read = koko_drivers::grok::read_account_usage(cwd, context.binary.as_ref(), &context.env);
            tokio::time::timeout(crate::usage::GROK_READ, read).await.ok().flatten().map(|(limits, _)| limits)
        }
        ProviderKind::Muse => koko_drivers::muse::account::read_account_usage(cwd, context.binary.as_ref(), &context.env).await,
        // Read as the usage monitor does, so both share one set of pauses and never start `agy`
        // twice for the same account. A named account's environment names its own home.
        ProviderKind::Antigravity => {
            koko_drivers::antigravity::read_account_usage(&crate::usage::user_home(), context.binary.as_ref(), &context.env, false)
                .await
                .ok()
        }
        _ => None,
    };
    Ok(ProviderUsage { limits, ..Default::default() })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pi_sign_in_is_the_credentials_file_changing() {
        let then = std::time::SystemTime::UNIX_EPOCH;
        let later = then + std::time::Duration::from_secs(1);
        assert!(auth_file_signed_in(None, Some((10, then))), "a first login writes the file");
        assert!(auth_file_signed_in(Some((10, then)), Some((12, later))), "signing in again rewrites it");
        assert!(!auth_file_signed_in(Some((10, then)), Some((10, then))), "untouched is no sign-in");
        assert!(!auth_file_signed_in(None, None), "a cancelled login writes nothing");
        assert!(!auth_file_signed_in(Some((10, then)), Some((0, later))), "an emptied file is not a sign-in");
    }
    #[test]
    fn pi_sign_in_poll_checks_the_file_before_the_terminal() {
        let then = std::time::SystemTime::UNIX_EPOCH;
        assert_eq!(pi_sign_in_poll(None, Some((10, then)), false), PiSignInPoll::SignedIn, "a write then a close still counts");
        assert_eq!(pi_sign_in_poll(None, None, false), PiSignInPoll::Stop, "a close with no write stops");
        assert_eq!(pi_sign_in_poll(None, None, true), PiSignInPoll::KeepWatching, "a live terminal keeps polling");
    }
    #[test]
    fn precedence_and_default_isolation() {
        let mut p = ProviderSettings { default_account: Some("work".into()), ..Default::default() };
        p.project_accounts.insert("/project".into(), "project".into());
        assert_eq!(resolve(&p, Some("/project"), Some("thread")), "thread");
        assert_eq!(resolve(&p, Some("/project"), None), "project");
        assert_eq!(resolve(&p, None, None), "work");
        assert_eq!(environment(&p, ProviderKind::ClaudeCode, "default").unwrap(), p.env);
        let isolated = std::env::temp_dir().join("isolated");
        p.accounts.insert(
            "work".into(),
            ProviderAccount { name: "Work".into(), directory: isolated.to_string_lossy().into_owned(), ..Default::default() },
        );
        let claude = environment(&p, ProviderKind::ClaudeCode, "work").unwrap();
        assert_eq!(Path::new(&claude["CLAUDE_CONFIG_DIR"]), isolated);
        assert!(!claude.contains_key("HOME"));
        let cursor = environment(&p, ProviderKind::Cursor, "work").unwrap();
        assert_eq!(Path::new(&cursor["KOKO_CURSOR_AUTH_FILE"]), isolated.join("auth.json"));
        assert_eq!(Path::new(&cursor["KOKO_CURSOR_STATE_DIR"]), isolated.join("sessions"));
        assert!(environment(&p, ProviderKind::Codex, "missing").is_err());
    }
}

#[cfg(test)]
mod native_environment_tests {
    use super::*;
    #[test]
    fn every_harness_uses_its_native_account_root_without_replacing_regular_home() {
        let mut provider = ProviderSettings::default();
        provider.env.insert("HOME".into(), "/regular-home-sentinel".into());
        provider.env.insert("OMP_PROFILE".into(), "regular-profile".into());
        provider.accounts.insert(
            "work".into(),
            ProviderAccount {
                name: "Work".into(),
                directory: std::env::temp_dir().join("scratch-work-account").to_string_lossy().into_owned(),
                ..Default::default()
            },
        );
        for (kind, expected) in [
            (ProviderKind::ClaudeCode, "CLAUDE_CONFIG_DIR=/scratch-work-account"),
            (ProviderKind::Codex, "CODEX_HOME=/scratch-work-account"),
            (ProviderKind::Cursor, "KOKO_CURSOR_STATE_DIR=/scratch-work-account/sessions"),
            (ProviderKind::Pi, "PI_CODING_AGENT_DIR=/scratch-work-account"),
            (ProviderKind::Omp, "PI_CODING_AGENT_DIR=/scratch-work-account"),
            (ProviderKind::Opencode, "XDG_DATA_HOME=/scratch-work-account/data"),
        ] {
            let named = environment(&provider, kind, "work").unwrap();
            let output = crate::test_support::environment_command().env_clear().envs(&named).output().unwrap();
            let captured = String::from_utf8(output.stdout).unwrap();
            let (key, suffix) = expected.split_once("=/scratch-work-account").unwrap();
            let wanted = std::env::temp_dir().join("scratch-work-account").join(suffix.trim_start_matches('/'));
            let actual = captured.lines().find_map(|line| line.strip_prefix(&format!("{key}="))).unwrap();
            assert_eq!(Path::new(actual), wanted, "{kind}");
            assert!(captured.contains("HOME=/regular-home-sentinel"));
            assert_eq!(environment(&provider, kind, "default").unwrap(), provider.env);
            if kind == ProviderKind::Omp {
                assert_eq!(named["OMP_PROFILE"], "");
            }
        }
    }

    #[test]
    fn named_native_process_does_not_inherit_regular_cli_api_credentials() {
        let mut provider = ProviderSettings::default();
        provider.env.insert("CURSOR_API_KEY".into(), "regular-cli-sentinel".into());
        provider.accounts.insert(
            "work".into(),
            ProviderAccount {
                name: "Work".into(),
                directory: std::env::temp_dir().join("scratch-work-account").to_string_lossy().into_owned(),
                ..Default::default()
            },
        );
        let named = environment(&provider, ProviderKind::Cursor, "work").unwrap();
        let output = crate::test_support::environment_command()
            .env_clear()
            .env("CURSOR_API_KEY", "inherited-cli-sentinel")
            .envs(&named)
            .output()
            .unwrap();
        let captured = String::from_utf8(output.stdout).unwrap();
        assert!(!captured.contains("regular-cli-sentinel"));
        assert!(!captured.contains("inherited-cli-sentinel"));
        let actual = captured.lines().find_map(|line| line.strip_prefix("KOKO_CURSOR_AUTH_FILE=")).unwrap();
        assert_eq!(Path::new(actual), std::env::temp_dir().join("scratch-work-account/auth.json"));
        assert_eq!(environment(&provider, ProviderKind::Cursor, "default").unwrap()["CURSOR_API_KEY"], "regular-cli-sentinel");
    }
}

#[cfg(test)]
mod management_tests {
    use super::*;
    const FAKE_CLAUDE: &str = r#"#!/bin/sh
case "$1 $2" in
"auth status")
  if [ -e "$CLAUDE_CONFIG_DIR/.signed-in" ]; then
    printf '{"loggedIn":true,"authMethod":"claude.ai","email":"%s","subscriptionType":"max","orgName":"Org"}\n' "$(cat "$CLAUDE_CONFIG_DIR/.signed-in")"
    exit 0
  fi
  echo '{"loggedIn":false}'
  exit 1 ;;
"auth logout") rm -f "$CLAUDE_CONFIG_DIR/.signed-in"; exit 0 ;;
esac
exit 2
"#;

    struct Fixture {
        state: AppState,
        root: PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn fixture() -> Fixture {
        let root = std::env::temp_dir().join(format!("koko-accounts-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(root.join("bin")).unwrap();
        let binary = crate::test_support::powershell_script(
            &root.join("bin"),
            "claude",
            FAKE_CLAUDE,
            r#"
$dir = $env:CLAUDE_CONFIG_DIR
if ($args[0] -eq 'auth' -and $args[1] -eq 'status') {
    if (Test-Path "$dir/.signed-in") {
        @{ loggedIn = $true; authMethod = 'claude.ai'; email = ([IO.File]::ReadAllText([IO.Path]::Combine($dir, '.signed-in'))); subscriptionType = 'max'; orgName = 'Org' } | ConvertTo-Json -Compress
        exit 0
    }
    '{"loggedIn":false}'
    exit 1
}
if ($args[0] -eq 'auth' -and $args[1] -eq 'logout') {
    Remove-Item -Force -ErrorAction SilentlyContinue "$dir/.signed-in"
    exit 0
}
exit 2
"#,
        );
        let paths = crate::config::Paths::resolve(Some(root.join("data"))).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        let mut settings = state.settings.get();
        settings.providers.entry(ProviderKind::ClaudeCode).or_default().binary = Some(binary.to_string_lossy().into_owned());
        state.settings.set(settings).unwrap();
        Fixture { state, root }
    }

    fn add(fixture: &Fixture, id: &str, directory: &Path, color: Option<&str>) {
        std::fs::create_dir_all(directory).unwrap();
        let mut settings = fixture.state.settings.get();
        settings.providers.entry(ProviderKind::ClaudeCode).or_default().accounts.insert(
            id.into(),
            ProviderAccount {
                name: id.into(),
                directory: directory.to_string_lossy().into_owned(),
                color: color.map(str::to_string),
                ..Default::default()
            },
        );
        fixture.state.settings.set(settings).unwrap();
    }

    fn claude(instance: &str) -> ProviderInstance {
        ProviderInstance { kind: ProviderKind::ClaudeCode, instance: instance.into() }
    }

    #[test]
    fn colors_are_validated_and_assigned_in_palette_order_then_cycle() {
        assert!(validate_color("blue").is_ok());
        assert!(validate_color("red").is_err(), "red carries error semantics");
        assert!(validate_color("#0169cc").is_err(), "the protocol stores keys, not hex values");
        let mut provider = ProviderSettings::default();
        assert_eq!(next_color(&provider), "blue");
        for (index, color) in ACCOUNT_COLORS.iter().enumerate() {
            provider.accounts.insert(format!("a{index}"), ProviderAccount { color: Some((*color).into()), ..Default::default() });
        }
        assert_eq!(next_color(&provider), ACCOUNT_COLORS[0], "cycles once all six are taken");
        provider.accounts.remove("a1");
        assert_eq!(next_color(&provider), "green");
        let mut settings = Settings::default();
        settings.providers.entry(ProviderKind::Codex).or_default().accounts.insert(
            "x".into(),
            ProviderAccount { name: "X".into(), directory: "/x".into(), color: Some("red".into()), ..Default::default() },
        );
        assert!(validate(&settings).is_err());
    }

    #[tokio::test]
    async fn list_puts_the_cli_account_first_with_identity_and_status() {
        let fixture = fixture();
        let work = fixture.root.join("data/accounts/claude/work");
        add(&fixture, "work", &work, Some("green"));
        std::fs::write(work.join(".signed-in"), "dev@arunika.co").unwrap();
        let list = list(&fixture.state, AccountsListParams { kind: Some(ProviderKind::ClaudeCode), refresh: false }).await.unwrap();
        assert_eq!(list.accounts.len(), 2);
        let cli = &list.accounts[0];
        assert_eq!(
            (cli.name.as_str(), cli.provider.instance.as_str(), cli.is_default, cli.can_sign_out),
            ("CLI account", "default", true, false)
        );
        let named = &list.accounts[1];
        assert_eq!(named.status, AccountStatus::SignedIn);
        assert_eq!(named.identity.as_ref().unwrap().plan.as_deref(), Some("Max"));
        assert_eq!(named.color.as_deref(), Some("green"));
        assert!(named.managed && named.can_sign_out && !named.is_default);
        // The probe wrote the identity back for instant rendering.
        let stored = &fixture.state.settings.get().providers[&ProviderKind::ClaudeCode].accounts["work"];
        assert_eq!(stored.email.as_deref(), Some("dev@arunika.co"));
    }

    #[tokio::test]
    async fn update_validates_and_the_cli_account_is_fixed() {
        let fixture = fixture();
        add(&fixture, "work", &fixture.root.join("work"), Some("blue"));
        let renamed = update(
            &fixture.state,
            AccountsUpdateParams {
                kind: ProviderKind::ClaudeCode,
                instance: "work".into(),
                name: Some("  Client  ".into()),
                color: Some("pink".into()),
            },
        )
        .await
        .unwrap();
        assert_eq!((renamed.name.as_str(), renamed.color.as_deref()), ("Client", Some("pink")));
        for (name, color) in [(Some(String::new()), None), (Some("x".repeat(121)), None), (None, Some("red".to_string()))] {
            let result =
                update(&fixture.state, AccountsUpdateParams { kind: ProviderKind::ClaudeCode, instance: "work".into(), name, color }).await;
            assert!(result.is_err());
        }
        let default = update(
            &fixture.state,
            AccountsUpdateParams { kind: ProviderKind::ClaudeCode, instance: "default".into(), name: Some("x".into()), color: None },
        )
        .await;
        assert!(default.is_err());
        assert!(sign_out(&fixture.state, claude("default").into()).await.is_err());
        assert!(remove(&fixture.state, claude("default")).await.is_err());
    }

    #[tokio::test]
    async fn sign_out_signs_the_folder_out_and_marks_the_account() {
        let fixture = fixture();
        let work = fixture.root.join("data/accounts/claude/work");
        add(&fixture, "work", &work, None);
        std::fs::write(work.join(".signed-in"), "dev@arunika.co").unwrap();
        let summary = sign_out(&fixture.state, claude("work").into()).await.unwrap();
        assert_eq!(summary.status, AccountStatus::SignedOut);
        assert!(!work.join(".signed-in").exists());
        assert!(fixture.state.orchestrator.admit_signed_out_for_test(&claude("work")));
    }

    #[tokio::test]
    async fn an_account_signed_in_again_by_another_route_is_no_longer_signed_out() {
        let fixture = fixture();
        let work = fixture.root.join("data/accounts/claude/work");
        add(&fixture, "work", &work, None);
        std::fs::write(work.join(".signed-in"), "dev@arunika.co").unwrap();
        sign_out(&fixture.state, claude("work").into()).await.unwrap();
        assert!(fixture.state.orchestrator.admit_signed_out_for_test(&claude("work")));
        // A cached read right after the sign-out still says signed out.
        list(&fixture.state, AccountsListParams { kind: Some(ProviderKind::ClaudeCode), refresh: false }).await.unwrap();
        assert!(fixture.state.orchestrator.admit_signed_out_for_test(&claude("work")));
        // Signed in from a shell (or `providers.accounts.sign_in`'s terminal, or a borrow): the next probe sees it.
        std::fs::write(work.join(".signed-in"), "dev@arunika.co").unwrap();
        let listed = list(&fixture.state, AccountsListParams { kind: Some(ProviderKind::ClaudeCode), refresh: true }).await.unwrap();
        assert_eq!(listed.accounts[1].status, AccountStatus::SignedIn);
        assert!(!fixture.state.orchestrator.admit_signed_out_for_test(&claude("work")), "threads may use it again");
    }

    #[tokio::test]
    async fn removing_the_default_account_here_keeps_the_shared_default_and_projects() {
        let fixture = fixture();
        let work = fixture.root.join("data/accounts/claude/work");
        add(&fixture, "work", &work, None);
        let repo = "root:abc".to_string();
        let mut settings = fixture.state.settings.get();
        let provider = settings.providers.get_mut(&ProviderKind::ClaudeCode).unwrap();
        provider.accounts.get_mut("work").unwrap().email = Some("work@example.com".into());
        settings.accounts_shared.defaults.insert(ProviderKind::ClaudeCode, "claude-code:work@example.com".into());
        settings
            .accounts_shared
            .projects
            .entry(repo.clone())
            .or_default()
            .insert(ProviderKind::ClaudeCode, "claude-code:work@example.com".into());
        fixture.state.settings.set(settings).unwrap();
        assert_eq!(fixture.state.settings.get().providers[&ProviderKind::ClaudeCode].default_account.as_deref(), Some("work"));

        remove(&fixture.state, claude("work")).await.unwrap();
        let settings = fixture.state.settings.get();
        assert_eq!(resolve(&settings.providers[&ProviderKind::ClaudeCode], None, None), "default", "this machine falls back");
        assert_eq!(
            settings.accounts_shared.defaults[&ProviderKind::ClaudeCode],
            "claude-code:work@example.com",
            "every other machine keeps it"
        );
        assert_eq!(settings.accounts_shared.projects[&repo][&ProviderKind::ClaudeCode], "claude-code:work@example.com");
        let unfollowed = unfollowed_defaults(&fixture.state, &settings, None);
        assert_eq!(unfollowed.len(), 1, "and this machine says it can't follow it");
    }

    #[tokio::test]
    async fn remove_deletes_only_managed_folders_and_clears_references() {
        let fixture = fixture();
        let managed = fixture.root.join("data/accounts/claude/managed");
        let outside = fixture.root.join("existing-folder");
        add(&fixture, "managed", &managed, None);
        add(&fixture, "outside", &outside, None);
        std::fs::write(outside.join("keep"), "x").unwrap();
        let mut settings = fixture.state.settings.get();
        let provider = settings.providers.get_mut(&ProviderKind::ClaudeCode).unwrap();
        provider.default_account = Some("managed".into());
        provider.project_accounts.insert("/projects/a".into(), "managed".into());
        provider.project_accounts.insert("/projects/b".into(), "outside".into());
        fixture.state.settings.set(settings).unwrap();

        remove(&fixture.state, claude("managed")).await.unwrap();
        assert!(!managed.exists(), "a Koko-created folder is deleted");
        let provider = fixture.state.settings.get().providers[&ProviderKind::ClaudeCode].clone();
        assert!(provider.default_account.is_none());
        assert_eq!(provider.project_accounts.get("/projects/a"), None);
        assert_eq!(provider.project_accounts.get("/projects/b").map(String::as_str), Some("outside"));

        remove(&fixture.state, claude("outside")).await.unwrap();
        assert!(outside.join("keep").exists(), "an existing folder stays");
        assert!(fixture.state.settings.get().providers[&ProviderKind::ClaudeCode].accounts.is_empty());
        assert!(remove(&fixture.state, claude("outside")).await.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn removing_an_account_folder_never_touches_shared_conversations() {
        let root = std::env::temp_dir().join(format!("koko-remove-test-{}", uuid::Uuid::now_v7()));
        let shared = root.join("shared");
        std::fs::create_dir_all(shared.join("sessions/2026")).unwrap();
        std::fs::write(shared.join("sessions/2026/rollout.jsonl"), "conversation").unwrap();
        std::fs::create_dir_all(shared.join("projects/-repo")).unwrap();
        std::fs::write(shared.join("projects/-repo/session.jsonl"), "claude conversation").unwrap();
        for (kind, name, link) in [(ProviderKind::Codex, "codex", "sessions"), (ProviderKind::ClaudeCode, "claude", "projects")] {
            let account = root.join(name);
            std::fs::create_dir_all(account.join("cache")).unwrap();
            std::fs::write(account.join("auth.json"), "secret").unwrap();
            std::os::unix::fs::symlink(shared.join(link), account.join(link)).unwrap();
            remove_account_folder(kind, &account);
            assert!(!account.join("auth.json").exists() && !account.join("cache").exists(), "{kind}");
        }
        // Codex keeps the link its database recorded paths through; Claude's folder is gone.
        assert_eq!(std::fs::read_to_string(root.join("codex/sessions/2026/rollout.jsonl")).unwrap(), "conversation");
        assert!(!root.join("claude").exists());
        assert_eq!(std::fs::read_to_string(shared.join("projects/-repo/session.jsonl")).unwrap(), "claude conversation");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn managed_folders_are_only_those_under_the_accounts_directory() {
        let root = std::env::temp_dir().join(format!("koko-managed-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(root.join("accounts/claude/a")).unwrap();
        // Resolve symlinks (macOS temp dirs) so unresolvable paths compare like they do on Linux.
        let root = root.canonicalize().unwrap();
        assert!(is_managed(&root, &root.join("accounts/claude/a").to_string_lossy()));
        assert!(!is_managed(&root, &root.join("accounts").to_string_lossy()));
        assert!(!is_managed(&root, &root.join("accounts/../elsewhere").to_string_lossy()));
        assert!(!is_managed(&root, "/Users/someone/.claude-work"));
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod grok_build_tests {
    use super::*;

    #[test]
    fn a_named_grok_build_account_has_its_own_home_and_no_borrowed_key() {
        let mut provider = ProviderSettings::default();
        let directory = std::env::temp_dir().join("grok-second").to_string_lossy().into_owned();
        let account = ProviderAccount { name: "Second".into(), directory: directory.clone(), ..Default::default() };
        provider.accounts.insert("second".into(), account);
        provider.env.insert("CURSOR_API_KEY".into(), "key".into());
        let second = environment(&provider, ProviderKind::GrokBuild, "second").unwrap();
        assert_eq!(second["GROK_HOME"], directory);
        for key in credential_keys(ProviderKind::GrokBuild) {
            assert_eq!(second[*key], "", "{key} must not sign the named account in as someone else");
        }
        // The default account is the machine's own login, with the key it may carry.
        let default = environment(&provider, ProviderKind::GrokBuild, "default").unwrap();
        assert_eq!((default["CURSOR_API_KEY"].as_str(), default.get("GROK_HOME")), ("key", None));
        let mut settings = Settings::default();
        settings.providers.insert(ProviderKind::GrokBuild, provider);
        validate(&settings).unwrap();
    }

    #[test]
    fn a_named_muse_account_has_its_own_login_and_no_borrowed_key() {
        let mut provider = ProviderSettings::default();
        let directory = std::env::temp_dir().join("muse-second");
        let account = ProviderAccount { name: "Second".into(), directory: directory.to_string_lossy().into_owned(), ..Default::default() };
        provider.accounts.insert("second".into(), account);
        provider.env.insert("META_API_KEY".into(), "key".into());
        let second = environment(&provider, ProviderKind::Muse, "second").unwrap();
        assert_eq!(PathBuf::from(&second["XDG_CONFIG_HOME"]), directory.join("config"));
        // Left out of the process, so the key can't sign this account in as someone else.
        assert_eq!(second["META_API_KEY"], "");
        let mut command = tokio::process::Command::new("muse");
        command.env("META_API_KEY", "inherited");
        koko_protocol::process::apply_spawn_env(&mut command, &second);
        assert!(command.as_std().get_envs().any(|(key, value)| key == "META_API_KEY" && value.is_none()));
        assert!(!second.contains_key("XDG_DATA_HOME"), "conversations are shared, so a chat continues on another account");
        let default = environment(&provider, ProviderKind::Muse, "default").unwrap();
        assert_eq!((default["META_API_KEY"].as_str(), default.get("XDG_CONFIG_HOME")), ("key", None));
        let unset = environment(&ProviderSettings::default(), ProviderKind::Muse, "default").unwrap();
        assert_eq!(unset["META_API_KEY"], "", "one the daemon inherited is not used either");
    }

    #[tokio::test]
    async fn acp_catalog_never_prepends_default_instance() {
        let dir = crate::network::testutil::TempDir::new("acp-catalog-instances");
        let paths = crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap();
        let state = AppState::initialize_in_memory(&paths).unwrap();
        let mut settings = state.settings.get();
        settings.providers.entry(ProviderKind::Acp).or_default().accounts.insert(
            "copilot".into(),
            ProviderAccount {
                name: "GitHub Copilot".into(),
                directory: dir.path().join("copilot").to_string_lossy().into_owned(),
                acp: Some(AcpAgent { source: AcpAgentSource::Local, program: "nonexistent-copilot-bin".into(), ..Default::default() }),
                ..Default::default()
            },
        );
        state.settings.set(settings).unwrap();
        let status = catalog(
            &state,
            AccountsCatalogParams {
                provider: ProviderInstance { kind: ProviderKind::Acp, instance: "copilot".into() },
                project_id: None,
                force_refresh: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(status.instances, vec!["copilot".to_string()]);
        assert!(!status.instances.contains(&"default".to_string()));
    }
}
