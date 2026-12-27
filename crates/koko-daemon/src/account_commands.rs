//! A stable terminal command per named provider account (#295): in a Koko
//! terminal, `claude-work` or `codex-personal` runs that provider with the
//! account's directory and environment, while the plain command keeps meaning
//! the terminal login.
//!
//! The commands are small generated shims in `<data dir>/account-commands/`,
//! a folder Koko puts first on `PATH` for the shells it spawns. Nothing is
//! written to the user's shell startup files, and the folder is regenerated
//! from the current settings every time a shell terminal opens, so renames,
//! disabling a provider, and removing an account are reflected in the next
//! terminal. A name that already resolves to a real program on `PATH` is
//! never shadowed: that account's command is skipped and the reason is
//! reported in the daemon log and in the folder's `README.txt`.
//!
//! Secret values never reach a shim file. An account whose environment is
//! only directories and plain values gets a direct shim; one whose
//! environment carries a secret (a `koko-secret:` reference or a credential
//! value) gets a shim that re-enters this binary as `kokod account-exec`,
//! which resolves the secret through the existing secret store at run time,
//! the same path a provider process spawn uses.

use anyhow::{Context, Result, anyhow, ensure};
use koko_protocol::{ProviderKind, Settings};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

/// The folder (inside the data directory) holding the generated commands.
pub const COMMANDS_DIR: &str = "account-commands";

/// Environment variable naming that folder inside a Koko terminal, so the
/// commands and the `README.txt` report are one `ls` away.
pub const COMMANDS_ENV: &str = "KOKO_ACCOUNT_COMMANDS";

/// What the terminal layer needs to (re)generate the commands: the current
/// settings, the data directory, and this daemon binary (the secret-runtime
/// shim re-enters it).
pub struct Source {
    pub settings: Settings,
    pub data_dir: PathBuf,
    pub daemon_exe: PathBuf,
}

/// Produces a fresh [`Source`] from the live settings each time a shell
/// terminal opens.
pub type SourceFn = std::sync::Arc<dyn Fn() -> Source + Send + Sync>;

/// One command to generate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Command {
    pub name: String,
    pub kind: ProviderKind,
    pub instance: String,
    pub account_name: String,
    pub body: Body,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Body {
    /// Run the provider directly with this (secret-free) environment.
    Direct { program: String, args: Vec<String>, env: BTreeMap<String, String> },
    /// Re-enter `kokod account-exec`, which resolves secrets at run time.
    Runtime,
}

/// An account that gets no command, and why, in plain words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skipped {
    pub name: String,
    pub account_name: String,
    pub reason: String,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Plan {
    pub commands: Vec<Command>,
    pub skipped: Vec<Skipped>,
}

/// The command name for an account: the provider's plain command plus a slug
/// of the account name (`claude-work`). ACP agents have no plain command, so
/// the slug stands alone. `None` when the name has nothing slug-able in it.
pub fn command_name(kind: ProviderKind, account_name: &str) -> Option<String> {
    let slug = slugify(account_name)?;
    match kind {
        ProviderKind::Acp => Some(slug),
        _ => Some(format!("{}-{slug}", kind.default_binary())),
    }
}

fn slugify(name: &str) -> Option<String> {
    let mut slug = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_end_matches('-').to_string();
    (!slug.is_empty()).then_some(slug)
}

/// Names a generated command must never take, even when the program is not
/// installed right now: the plain provider commands keep their meaning.
fn reserved(name: &str) -> bool {
    name == "koko" || name == "kokod" || ProviderKind::EVERY.iter().any(|kind| kind.default_binary() == name)
}

/// Whether an environment entry carries a secret value, so it must not be
/// written into a shim file.
fn secret_entry(kind: ProviderKind, key: &str, value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    if crate::secret_store::parse_reference(value).is_some() {
        return true;
    }
    if crate::provider_accounts::credential_keys(kind).contains(&key) {
        return true;
    }
    const SECRET_PARTS: &[&str] = &[
        "API_KEY",
        "APIKEY",
        "ACCESS_KEY",
        "AUTHORIZATION",
        "CREDENTIAL",
        "OAUTH",
        "PASSWD",
        "PASSWORD",
        "PRIVATE_KEY",
        "SECRET",
        "TOKEN",
    ];
    let upper = key.to_ascii_uppercase();
    SECRET_PARTS.iter().any(|part| upper.contains(part))
}

fn valid_env_name(key: &str) -> bool {
    !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !key.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// Plan the commands for the current settings. `path_var` is the `PATH` the
/// new terminal will see (without our folder), used to detect collisions
/// with real programs.
pub fn plan(settings: &Settings, path_var: &str) -> Plan {
    let mut plan = Plan::default();
    let mut taken: BTreeSet<String> = BTreeSet::new();
    for kind in ProviderKind::EVERY {
        if settings.disabled_providers.contains(&kind) {
            continue;
        }
        let Some(provider) = settings.providers.get(&kind) else { continue };
        for (instance, account) in &provider.accounts {
            let Some(name) = command_name(kind, &account.name) else {
                plan.skipped.push(Skipped {
                    name: String::new(),
                    account_name: account.name.clone(),
                    reason: "the account name has no letters or digits to build a command from; rename the account".into(),
                });
                continue;
            };
            let skip = |plan: &mut Plan, reason: String| {
                plan.skipped.push(Skipped { name: name.clone(), account_name: account.name.clone(), reason });
            };
            if kind == ProviderKind::Cursor {
                skip(&mut plan, "Cursor accounts sign in through Koko's own runtime and have no plain terminal command".into());
                continue;
            }
            if reserved(&name) {
                skip(&mut plan, format!("`{name}` is a plain provider command and keeps its meaning; rename the account"));
                continue;
            }
            if !taken.insert(name.clone()) {
                skip(&mut plan, format!("another account already uses `{name}`; rename one of them"));
                continue;
            }
            if let Some(existing) = find_on_path(&name, path_var) {
                skip(
                    &mut plan,
                    format!("`{name}` already runs {} on this machine, so Koko does not shadow it; rename the account", existing.display()),
                );
                continue;
            }
            let env = match crate::provider_accounts::unresolved_environment(provider, kind, instance) {
                Ok(env) => env,
                Err(error) => {
                    skip(&mut plan, format!("the account environment is unavailable: {error}"));
                    continue;
                }
            };
            let needs_runtime = env.iter().any(|(key, value)| secret_entry(kind, key, value))
                || (cfg!(windows) && env.values().any(|value| value.contains(['"', '%', '\n', '\r'])));
            let body = if needs_runtime {
                Body::Runtime
            } else {
                let (program, args) = match kind {
                    ProviderKind::Acp => match account.acp.as_ref() {
                        Some(agent) if !agent.program.trim().is_empty() => (agent.program.clone(), agent.args.clone()),
                        _ => {
                            skip(&mut plan, "this agent has no command; remove it and add it again".into());
                            continue;
                        }
                    },
                    _ => {
                        let binary = provider.binary.clone().map(PathBuf::from);
                        let program = koko_drivers::binary::resolve(kind, binary.as_ref())
                            .map(|path| path.to_string_lossy().into_owned())
                            .unwrap_or_else(|_| kind.default_binary().to_string());
                        (program, Vec::new())
                    }
                };
                let mut env: BTreeMap<String, String> = env.into_iter().filter(|(key, _)| valid_env_name(key)).collect();
                if kind == ProviderKind::Antigravity {
                    // A plain `agy` run finds its profile through `HOME`
                    // (`<home>/.gemini`); the account folder is that home.
                    env.insert("HOME".into(), account.directory.clone());
                    env.insert("USERPROFILE".into(), account.directory.clone());
                }
                // The launch marker names the ACP session Koko started; it
                // never belongs in a terminal command.
                env.remove(koko_drivers::acp_agent::LAUNCH_ENV);
                Body::Direct { program, args, env }
            };
            plan.commands.push(Command { name, kind, instance: instance.clone(), account_name: account.name.clone(), body });
        }
    }
    plan
}

/// The real program `name` already resolves to on `path_var`, if any.
fn find_on_path(name: &str, path_var: &str) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(name);
        if is_runnable(&candidate) {
            return Some(candidate);
        }
        #[cfg(windows)]
        for ext in [".exe", ".com", ".bat", ".cmd"] {
            let candidate = dir.join(format!("{name}{ext}"));
            if is_runnable(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn is_runnable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn sh_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn cmd_quote(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

/// The shim file for one command. Unix shells (bash, zsh, fish, sh) all run
/// the `#!/bin/sh` form through `PATH`; Windows shells (PowerShell, cmd)
/// run the `.cmd` form.
pub fn shim_contents(command: &Command, source: &Source) -> String {
    if cfg!(windows) {
        let mut out = String::from(
            "@echo off\r\nrem Generated by Koko for one provider account. Regenerated when a Koko terminal opens; edits are overwritten.\r\n",
        );
        match &command.body {
            Body::Direct { program, args, env } => {
                for (key, value) in env {
                    out.push_str(&format!("set \"{key}={value}\"\r\n"));
                }
                out.push_str(&cmd_quote(program));
                for arg in args {
                    out.push(' ');
                    out.push_str(&cmd_quote(arg));
                }
                out.push_str(" %*\r\nexit /b %ERRORLEVEL%\r\n");
            }
            Body::Runtime => {
                out.push_str(&format!(
                    "{} account-exec --data-dir {} {} {} -- %*\r\nexit /b %ERRORLEVEL%\r\n",
                    cmd_quote(&source.daemon_exe.to_string_lossy()),
                    cmd_quote(&source.data_dir.to_string_lossy()),
                    command.kind.as_str(),
                    cmd_quote(&command.instance),
                ));
            }
        }
        out
    } else {
        let mut out = String::from(
            "#!/bin/sh\n# Generated by Koko for one provider account. Regenerated when a Koko terminal opens; edits are overwritten.\n",
        );
        match &command.body {
            Body::Direct { program, args, env } => {
                for (key, value) in env {
                    if value.is_empty() && koko_protocol::process::is_unset_when_blank(key) {
                        out.push_str(&format!("unset {key}\n"));
                    } else {
                        out.push_str(&format!("export {key}={}\n", sh_quote(value)));
                    }
                }
                out.push_str(&format!("exec {}", sh_quote(program)));
                for arg in args {
                    out.push(' ');
                    out.push_str(&sh_quote(arg));
                }
                out.push_str(" \"$@\"\n");
            }
            Body::Runtime => {
                out.push_str(&format!(
                    "exec {} account-exec --data-dir {} {} {} -- \"$@\"\n",
                    sh_quote(&source.daemon_exe.to_string_lossy()),
                    sh_quote(&source.data_dir.to_string_lossy()),
                    command.kind.as_str(),
                    sh_quote(&command.instance),
                ));
            }
        }
        out
    }
}

fn shim_file_name(name: &str) -> String {
    if cfg!(windows) { format!("{name}.cmd") } else { name.to_string() }
}

fn report(plan: &Plan) -> String {
    let mut out = String::from(
        "Provider account commands for Koko terminals.\n\
         Koko regenerates this folder from your accounts every time a terminal opens.\n\
         The plain provider command (for example `claude`) still means your terminal login.\n",
    );
    if plan.commands.is_empty() {
        out.push_str("\nNo account commands right now. Add a named account in Settings and open a new terminal.\n");
    } else {
        out.push_str("\nCommands:\n");
        for command in &plan.commands {
            out.push_str(&format!("  {}  {} account \"{}\"\n", command.name, command.kind.display_name(), command.account_name));
        }
    }
    if !plan.skipped.is_empty() {
        out.push_str("\nSkipped:\n");
        for skipped in &plan.skipped {
            if skipped.name.is_empty() {
                out.push_str(&format!("  \"{}\": {}\n", skipped.account_name, skipped.reason));
            } else {
                out.push_str(&format!("  {} (\"{}\"): {}\n", skipped.name, skipped.account_name, skipped.reason));
            }
        }
    }
    out
}

/// Regenerate the commands folder from `source` and return it when at least
/// one command exists (the caller then puts it first on the terminal's
/// `PATH`). Stale shims from renamed or removed accounts are deleted.
pub fn regenerate(source: &Source, path_var: &str) -> Result<Option<PathBuf>> {
    let dir = source.data_dir.join(COMMANDS_DIR);
    // Our own folder may already be on the inherited PATH (a shell inside a
    // Koko terminal started this daemon); its shims are not collisions.
    let path_var = std::env::join_paths(std::env::split_paths(path_var).filter(|entry| entry != &dir))
        .map(|joined| joined.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path_var.to_string());
    let plan = plan(&source.settings, &path_var);
    for skipped in &plan.skipped {
        tracing::warn!(
            account = %skipped.account_name,
            command = %skipped.name,
            "no terminal command for this account: {}",
            skipped.reason
        );
    }
    std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
    let mut wanted: BTreeSet<String> = BTreeSet::from(["README.txt".to_string()]);
    for command in &plan.commands {
        let file = shim_file_name(&command.name);
        wanted.insert(file.clone());
        write_atomic(&dir.join(&file), shim_contents(command, source).as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.join(&file), std::fs::Permissions::from_mode(0o755))?;
        }
    }
    write_atomic(&dir.join("README.txt"), report(&plan).as_bytes())?;
    // Anything else in the folder is a stale shim (renamed/removed account,
    // disabled provider) or our own temp file from an interrupted write.
    for entry in std::fs::read_dir(&dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !wanted.contains(&name) && entry.file_type().is_ok_and(|kind| kind.is_file()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok((!plan.commands.is_empty()).then_some(dir))
}

fn write_atomic(path: &Path, contents: &[u8]) -> Result<()> {
    if std::fs::read(path).is_ok_and(|existing| existing == contents) {
        return Ok(());
    }
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, contents).with_context(|| format!("write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("replace {}", path.display()))?;
    Ok(())
}

/// `kokod account-exec --data-dir <dir> <kind> <instance> -- <args…>`: run a
/// provider account from a terminal shim, resolving secret environment
/// values through the secret store at run time. Never returns on success on
/// Unix (the provider replaces this process); on Windows it waits and exits
/// with the provider's code.
pub fn exec_from_args(args: &[std::ffi::OsString]) -> Result<()> {
    let mut data_dir: Option<PathBuf> = None;
    let mut positional: Vec<String> = Vec::new();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let text = arg.to_string_lossy();
        match text.as_ref() {
            "--data-dir" => {
                data_dir = Some(PathBuf::from(iter.next().ok_or_else(|| anyhow!("--data-dir needs a folder"))?));
            }
            "--" => {
                rest.extend(iter.cloned());
                break;
            }
            _ => positional.push(text.into_owned()),
        }
    }
    ensure!(positional.len() == 2, "usage: kokod account-exec --data-dir <dir> <provider> <account> -- [args…]");
    let kind: ProviderKind = positional[0].parse().map_err(|_| anyhow!("unknown provider {:?}", positional[0]))?;
    let instance = &positional[1];
    let root = data_dir.or_else(crate::config::default_data_dir).ok_or_else(|| anyhow!("no home directory; pass --data-dir"))?;
    let paths = crate::config::Paths::resolve(Some(root))?;
    let settings: Settings = match std::fs::read_to_string(&paths.settings) {
        Ok(text) => serde_json::from_str(&text).with_context(|| format!("read {}", paths.settings.display()))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Settings::default(),
        Err(error) => return Err(error).with_context(|| format!("read {}", paths.settings.display())),
    };
    ensure!(
        !settings.disabled_providers.contains(&kind),
        "{} is disabled on this machine. Enable it in Koko Settings to use this account.",
        kind.display_name()
    );
    let provider = settings.providers.get(&kind).cloned().unwrap_or_default();
    let account = provider.accounts.get(instance).ok_or_else(|| {
        anyhow!("This {} account no longer exists. Open a new Koko terminal to refresh its commands.", kind.display_name())
    })?;
    // The existing secure runtime path: secrets resolve here, in memory,
    // exactly as they do when the daemon spawns a provider process.
    let store = koko_store::Store::open(&paths.db)?;
    let secrets = crate::secret_store::start(&paths.root, &paths.settings, &store)?;
    crate::secret_store::install(secrets);
    let mut env = crate::provider_accounts::environment(&provider, kind, instance)?;
    env.remove(koko_drivers::acp_agent::LAUNCH_ENV);
    if kind == ProviderKind::Antigravity {
        env.insert("HOME".into(), account.directory.clone());
        env.insert("USERPROFILE".into(), account.directory.clone());
    }
    let (program, mut program_args): (PathBuf, Vec<std::ffi::OsString>) = match kind {
        ProviderKind::Acp => {
            let agent = account
                .acp
                .as_ref()
                .filter(|agent| !agent.program.trim().is_empty())
                .ok_or_else(|| anyhow!("This agent has no command. Remove it and add it again in Koko Settings."))?;
            (PathBuf::from(&agent.program), agent.args.iter().map(std::ffi::OsString::from).collect())
        }
        _ => {
            let binary = provider.binary.clone().map(PathBuf::from);
            let program = koko_drivers::binary::resolve(kind, binary.as_ref()).map_err(|_| {
                anyhow!("{} was not found on this machine. Install it, or set its path in Koko Settings.", kind.default_binary())
            })?;
            (program, Vec::new())
        }
    };
    program_args.extend(rest);
    let mut command = std::process::Command::new(&program);
    command.args(&program_args);
    koko_protocol::process::apply_spawn_env_std(&mut command, &env);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = command.exec();
        Err(error).with_context(|| format!("run {}", program.display()))
    }
    #[cfg(not(unix))]
    {
        let status = command.status().with_context(|| format!("run {}", program.display()))?;
        std::process::exit(status.code().unwrap_or(1));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::{ProviderAccount, ProviderSettings};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("koko-account-commands-{}", uuid::Uuid::now_v7()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn account_path(directory: &str) -> String {
        if cfg!(windows) { format!("C:{directory}") } else { directory.into() }
    }

    fn settings_with(kind: ProviderKind, accounts: &[(&str, &str, &str)]) -> Settings {
        let mut settings = Settings::default();
        let provider = settings.providers.entry(kind).or_default();
        for (id, name, directory) in accounts {
            provider
                .accounts
                .insert((*id).into(), ProviderAccount { name: (*name).into(), directory: account_path(directory), ..Default::default() });
        }
        settings
    }

    #[test]
    fn command_names_are_the_plain_command_plus_a_slug() {
        assert_eq!(command_name(ProviderKind::ClaudeCode, "Work").as_deref(), Some("claude-work"));
        assert_eq!(command_name(ProviderKind::Codex, "Personal 2!").as_deref(), Some("codex-personal-2"));
        assert_eq!(command_name(ProviderKind::Antigravity, "Work").as_deref(), Some("agy-work"));
        assert_eq!(command_name(ProviderKind::Acp, "My Agent").as_deref(), Some("my-agent"));
        assert_eq!(command_name(ProviderKind::ClaudeCode, "🎀🎀"), None);
    }

    #[test]
    fn a_directory_account_gets_a_direct_command_with_its_directory() {
        let settings = settings_with(ProviderKind::ClaudeCode, &[("a1", "Work", "/data/accounts/claude/a1")]);
        let plan = plan(&settings, "/usr/bin");
        assert_eq!(plan.skipped, vec![]);
        assert_eq!(plan.commands.len(), 1);
        let command = &plan.commands[0];
        assert_eq!(command.name, "claude-work");
        let Body::Direct { env, .. } = &command.body else { panic!("expected a direct shim") };
        assert_eq!(env["CLAUDE_CONFIG_DIR"], account_path("/data/accounts/claude/a1"));
        // The named account suppresses the terminal login's API key.
        assert_eq!(env["ANTHROPIC_API_KEY"], "");
    }

    #[test]
    fn disabled_providers_and_cursor_accounts_get_no_command() {
        let mut settings = settings_with(ProviderKind::Codex, &[("a1", "Work", "/data/codex/a1")]);
        settings.disabled_providers.insert(ProviderKind::Codex);
        assert!(plan(&settings, "/usr/bin").commands.is_empty());

        let settings = settings_with(ProviderKind::Cursor, &[("a1", "Work", "/data/cursor/a1")]);
        let plan = plan(&settings, "/usr/bin");
        assert!(plan.commands.is_empty());
        assert_eq!(plan.skipped.len(), 1);
        assert!(plan.skipped[0].reason.contains("no plain terminal command"), "{}", plan.skipped[0].reason);
    }

    #[test]
    fn a_name_that_already_runs_a_program_is_reported_not_shadowed() {
        let dir = TempDir::new();
        let existing = dir.path().join("claude-work");
        koko_protocol::process::write_executable(&existing, "#!/bin/sh\n").unwrap();
        let settings = settings_with(ProviderKind::ClaudeCode, &[("a1", "Work", "/data/claude/a1")]);
        let plan = plan(&settings, &dir.path().to_string_lossy());
        assert!(plan.commands.is_empty());
        assert_eq!(plan.skipped.len(), 1);
        assert!(plan.skipped[0].reason.contains("already runs"), "{}", plan.skipped[0].reason);
        assert!(plan.skipped[0].reason.contains("does not shadow"), "{}", plan.skipped[0].reason);
    }

    #[test]
    fn duplicate_and_reserved_names_are_reported() {
        let settings = settings_with(ProviderKind::ClaudeCode, &[("a1", "Work", "/data/claude/a1"), ("a2", "work!", "/data/claude/a2")]);
        let duplicate = plan(&settings, "/usr/bin");
        assert_eq!(duplicate.commands.len(), 1);
        assert_eq!(duplicate.skipped.len(), 1);
        assert!(duplicate.skipped[0].reason.contains("another account already uses"), "{}", duplicate.skipped[0].reason);

        // An ACP agent named like a plain provider command keeps that meaning.
        let mut settings = Settings::default();
        settings
            .providers
            .entry(ProviderKind::Acp)
            .or_default()
            .accounts
            .insert("a1".into(), ProviderAccount { name: "claude".into(), directory: account_path("/data/acp/a1"), ..Default::default() });
        let reserved = plan(&settings, "/usr/bin");
        assert!(reserved.commands.is_empty());
        assert!(reserved.skipped[0].reason.contains("keeps its meaning"), "{}", reserved.skipped[0].reason);
    }

    #[test]
    fn secret_environment_uses_the_runtime_shim_and_never_reaches_a_file() {
        // A named account suppresses the provider credential keys (its login
        // lives in its directory), so the secret that forces the runtime
        // shim is a non-credential entry carrying a secret-store reference.
        let mut settings = settings_with(ProviderKind::Opencode, &[("a1", "Work", "/data/opencode/a1")]);
        settings
            .providers
            .get_mut(&ProviderKind::Opencode)
            .unwrap()
            .env
            .insert("MY_SERVICE_TOKEN".into(), "koko-secret:provider.opencode.MY_SERVICE_TOKEN".into());
        let plan = plan(&settings, "/usr/bin");
        assert_eq!(plan.commands.len(), 1);
        assert_eq!(plan.commands[0].body, Body::Runtime);

        let source = Source { settings, data_dir: PathBuf::from("/data"), daemon_exe: PathBuf::from("/opt/koko/kokod") };
        let shim = shim_contents(&plan.commands[0], &source);
        assert!(shim.contains("account-exec"), "{shim}");
        assert!(!shim.contains("koko-secret"), "{shim}");
        assert!(!shim.contains("MY_SERVICE_TOKEN"), "{shim}");
    }

    #[cfg(unix)]
    #[test]
    fn a_shim_unsets_the_key_muse_would_read_blank() {
        let env = BTreeMap::from([("META_API_KEY".to_string(), String::new()), ("XDG_CONFIG_HOME".into(), "/a/config".into())]);
        let command = Command {
            name: "muse-second".into(),
            kind: ProviderKind::Muse,
            instance: "second".into(),
            account_name: "Second".into(),
            body: Body::Direct { program: "/bin/muse".into(), args: Vec::new(), env },
        };
        let shim =
            shim_contents(&command, &Source { settings: Settings::default(), daemon_exe: "/bin/kokod".into(), data_dir: "/data".into() });
        assert!(shim.contains("unset META_API_KEY\nexport XDG_CONFIG_HOME='/a/config'\n"), "{shim}");
    }

    #[test]
    fn a_plain_secret_value_in_the_environment_also_uses_the_runtime_shim() {
        let mut settings = settings_with(ProviderKind::ClaudeCode, &[("a1", "Work", "/data/claude/a1")]);
        settings.providers.get_mut(&ProviderKind::ClaudeCode).unwrap().env.insert("MY_SERVICE_TOKEN".into(), "hunter2".into());
        let plan = plan(&settings, "/usr/bin");
        assert_eq!(plan.commands[0].body, Body::Runtime);
    }

    #[test]
    fn regenerate_writes_shims_and_removes_renamed_or_removed_accounts() {
        let dir = TempDir::new();
        let source =
            |settings: Settings| Source { settings, data_dir: dir.path().to_path_buf(), daemon_exe: PathBuf::from("/opt/koko/kokod") };
        let settings = settings_with(ProviderKind::ClaudeCode, &[("a1", "Work", "/data/claude/a1")]);
        let folder = regenerate(&source(settings), "/usr/bin").unwrap().expect("one command");
        let shim = folder.join(shim_file_name("claude-work"));
        assert!(shim.is_file());
        let contents = std::fs::read_to_string(&shim).unwrap();
        assert!(contents.contains("CLAUDE_CONFIG_DIR"), "{contents}");
        assert!(std::fs::read_to_string(folder.join("README.txt")).unwrap().contains("claude-work"));

        // Renamed: the old command vanishes, the new one appears.
        let settings = settings_with(ProviderKind::ClaudeCode, &[("a1", "Personal", "/data/claude/a1")]);
        regenerate(&source(settings), "/usr/bin").unwrap();
        assert!(!shim.exists());
        assert!(folder.join(shim_file_name("claude-personal")).is_file());

        // Removed: no commands, no folder on PATH, stale shims gone.
        let folder = regenerate(&source(Settings::default()), "/usr/bin").unwrap();
        assert!(folder.is_none());
        assert!(!dir.path().join(COMMANDS_DIR).join(shim_file_name("claude-personal")).exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_direct_shim_runs_the_provider_with_the_account_environment() {
        let dir = TempDir::new();
        let provider = dir.path().join("fake-claude");
        koko_protocol::process::write_executable(
            &provider,
            "#!/bin/sh\nprintf 'dir=%s key=[%s] args=%s\\n' \"$CLAUDE_CONFIG_DIR\" \"$ANTHROPIC_API_KEY\" \"$*\"\n",
        )
        .unwrap();
        let mut settings = settings_with(ProviderKind::ClaudeCode, &[("a1", "Work", "/data/claude/a1")]);
        settings.providers.get_mut(&ProviderKind::ClaudeCode).unwrap().binary = Some(provider.to_string_lossy().into_owned());
        let source = Source { settings, data_dir: dir.path().to_path_buf(), daemon_exe: PathBuf::from("/opt/koko/kokod") };
        let folder = regenerate(&source, "/usr/bin").unwrap().unwrap();
        let output = std::process::Command::new(folder.join("claude-work"))
            .args(["--resume", "it's me"])
            .env("ANTHROPIC_API_KEY", "terminal-login-key")
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "dir=/data/claude/a1 key=[] args=--resume it's me");
    }

    #[test]
    fn provider_settings_without_accounts_plan_nothing() {
        let mut settings = Settings::default();
        settings.providers.insert(ProviderKind::Codex, ProviderSettings::default());
        let plan = plan(&settings, "/usr/bin");
        assert!(plan.commands.is_empty() && plan.skipped.is_empty());
    }
}
