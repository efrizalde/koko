//! Cursor SDK setup for clients: the install and browser sign-in behind
//! `koko cursor install` / `login`, run by the daemon so nobody needs a
//! terminal. Both run in the background; clients poll `cursor.status`.
//! The shared driver installer embeds @cursor/sdk 1.4.2 and its exact-pinned
//! zod peer dependency, keeping setup and agent hosts on the same lockfile.
//!
//! An SDK an earlier release installed is updated here on its own, once, in the
//! background (`cursor::auto_update`): the user already set Cursor up, and a
//! release must not leave it unavailable until they find the Update button.
//! `cursor.status` reports that as `installing`, with a failure behind `error`.
//!
//! Sign-in is a device-style flow: the SDK polls Cursor until the browser
//! finishes, so the page can be opened on whichever machine the client is on.

use std::sync::Mutex;
use std::time::Duration;

use koko_drivers::ProbeContext;
use koko_drivers::cursor;
use koko_protocol::methods::{CursorAccount, CursorSetupAction, CursorSetupStatus};
use koko_protocol::{ProviderInstance, ProviderKind};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::sync::oneshot;

use crate::state::AppState;

/// Cursor's sign-in page stays valid for a while; stop waiting after this.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// How long `sign_in` waits for Cursor to issue the page before returning.
const PAGE_WAIT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct CursorSetup {
    progress: Mutex<Progress>,
}

#[derive(Default)]
struct Progress {
    installing: bool,
    sign_in: Option<SignIn>,
    error: Option<String>,
    generation: u64,
}

struct SignIn {
    generation: u64,
    url: Option<String>,
    /// Plain progress words for clients, cleared with the sign-in itself.
    message: Option<String>,
    cancel: Option<oneshot::Sender<()>>,
}

/// Before Cursor issues the sign-in page, there is no browser to finish in.
const SIGN_IN_STARTING: &str = "Starting Cursor sign-in…";
/// The page is out. Worded for any client watching, not only the one that
/// started it, so nobody is told to finish in a browser they never opened.
const SIGN_IN_WAITING: &str = "Waiting for the Cursor sign-in to finish…";

/// A provider progress line as clients may show it: one line, clipped, plain
/// secondary text and never an action. Empty or blank lines give nothing.
fn progress_line(text: &str) -> Option<String> {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!line.is_empty()).then(|| line.chars().take(160).collect())
}

impl CursorSetup {
    fn lock(&self) -> std::sync::MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn context(state: &AppState) -> ProbeContext {
    let settings = state.settings.get();
    let provider = crate::settings::provider_settings(&settings, ProviderKind::Cursor, None);
    // The provider binary setting is reserved for old ACP sessions.
    ProbeContext { binary: None, cwd: None, env: provider.env }
}

/// Lets this daemon update an earlier Cursor SDK by itself, and starts that
/// now if it applies. Providers refresh as soon as an attempt ends.
pub fn start(state: &AppState) {
    let catalogs = state.provider_catalogs.clone();
    cursor::enable_auto_update(move || {
        let catalogs = catalogs.clone();
        tokio::spawn(async move { catalogs.invalidate().await });
    });
    cursor::auto_update(&context(state));
}

pub async fn status(state: &AppState) -> CursorSetupStatus {
    let context = context(state);
    let installed = cursor::installed(&context);
    // Asking is what starts an overdue automatic update; it never waits for it.
    let updating = update_view(cursor::auto_update(&context));
    let (node_version, mut problem) = match cursor::node_version(&context).await {
        Ok(version) => (Some(version), None),
        Err(error) => (None, Some(cursor::reason(error))),
    };
    if problem.is_none() && !installed && !cursor::npm_available(&context) {
        problem = Some("Cursor’s SDK installs with npm, which comes with Node.js. Install Node.js, then try again.".into());
    }
    let (account, email) = if installed && node_version.is_some() {
        match cursor::auth_status(&context).await {
            Ok(value) => account(&value),
            Err(_) => (CursorAccount::Unknown, None),
        }
    } else {
        (CursorAccount::Unknown, None)
    };
    let progress = state.cursor_setup.lock();
    CursorSetupStatus {
        sdk_version: cursor::SDK_VERSION.into(),
        installed,
        previous_version: if installed { None } else { cursor::previous_version(&context) },
        node_version,
        problem,
        account,
        email,
        installing: progress.installing || updating.0,
        signing_in: progress.sign_in.is_some(),
        login_url: progress.sign_in.as_ref().and_then(|sign_in| sign_in.url.clone()),
        progress_message: progress.sign_in.as_ref().and_then(|sign_in| sign_in.message.clone()),
        error: progress.error.clone().or(updating.1),
    }
}

/// `installing` and the details of a failure, from the automatic update.
fn update_view(update: Option<cursor::Update>) -> (bool, Option<String>) {
    match update {
        Some(cursor::Update::Running) => (true, None),
        Some(cursor::Update::Failed(details)) => (false, Some(details)),
        None => (false, None),
    }
}

fn account(value: &Value) -> (CursorAccount, Option<String>) {
    let email = value["email"].as_str().filter(|email| !email.is_empty()).map(str::to_string);
    match value["status"].as_str() {
        Some("logged-in") => (CursorAccount::SignedIn, email),
        Some("logged-out") => (CursorAccount::SignedOut, None),
        Some("api-key") => (CursorAccount::ApiKey, None),
        _ => (CursorAccount::Unknown, None),
    }
}

pub async fn setup(state: &AppState, action: CursorSetupAction) -> anyhow::Result<CursorSetupStatus> {
    match action {
        CursorSetupAction::Install => install(state),
        CursorSetupAction::SignIn => sign_in(state).await?,
        CursorSetupAction::CancelSignIn => {
            let cancel = state.cursor_setup.lock().sign_in.as_mut().and_then(|sign_in| sign_in.cancel.take());
            if let Some(cancel) = cancel {
                let _ = cancel.send(());
            }
        }
        CursorSetupAction::SignOut => {
            cursor::sign_out(&context(state)).await.map_err(|error| anyhow::anyhow!(cursor::reason(error)))?;
            state.cursor_setup.lock().error = None;
            state.provider_catalogs.invalidate().await;
        }
    }
    Ok(status(state).await)
}

fn install(state: &AppState) {
    {
        let mut progress = state.cursor_setup.lock();
        if progress.installing {
            return;
        }
        progress.installing = true;
        progress.error = None;
    }
    let state = state.clone();
    tokio::spawn(async move {
        let result = cursor::install(&context(&state)).await;
        {
            let mut progress = state.cursor_setup.lock();
            progress.installing = false;
            progress.error = result.err().map(cursor::reason);
        }
        state.provider_catalogs.invalidate().await;
    });
}

/// Start the browser sign-in, or join the one already waiting, and return
/// once Cursor has issued the page (or the attempt failed).
async fn sign_in(state: &AppState) -> anyhow::Result<()> {
    let generation = {
        let mut progress = state.cursor_setup.lock();
        if progress.sign_in.is_none() {
            progress.generation += 1;
            progress.error = None;
            let generation = progress.generation;
            let mut command = cursor::login_command(&context(state))?;
            command.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
            command.kill_on_drop(true);
            let child = command.spawn()?;
            let (cancel, canceled) = oneshot::channel();
            progress.sign_in = Some(SignIn { generation, url: None, message: Some(SIGN_IN_STARTING.into()), cancel: Some(cancel) });
            tokio::spawn(run_sign_in(state.clone(), generation, child, canceled));
        }
        progress.generation
    };
    let waiting = async {
        loop {
            {
                let progress = state.cursor_setup.lock();
                match &progress.sign_in {
                    Some(sign_in) if sign_in.generation == generation && sign_in.url.is_none() => {}
                    _ => return,
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    let _ = tokio::time::timeout(PAGE_WAIT, waiting).await;
    Ok(())
}

async fn run_sign_in(state: AppState, generation: u64, mut child: tokio::process::Child, canceled: oneshot::Receiver<()>) {
    let stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let read_stderr = async move {
        let mut text = Vec::new();
        if let Some(stderr) = stderr.as_mut() {
            let _ = stderr.take(64 * 1024).read_to_end(&mut text).await;
        }
        text
    };
    let read_stdout = {
        let state = state.clone();
        async move {
            let mut signed_in = false;
            let Some(stdout) = stdout else { return false };
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
                match value["status"].as_str() {
                    Some("login-url") => {
                        let url = value["url"].as_str().filter(|url| url.starts_with("https://")).map(str::to_string);
                        let mut progress = state.cursor_setup.lock();
                        if let Some(sign_in) = progress.sign_in.as_mut().filter(|sign_in| sign_in.generation == generation) {
                            sign_in.url = url;
                            sign_in.message = Some(SIGN_IN_WAITING.into());
                        }
                    }
                    Some("logged-in") => signed_in = true,
                    // A progress line from the provider replaces the daemon's
                    // own words until the sign-in ends.
                    _ => {
                        if let Some(message) = value["message"].as_str().and_then(progress_line) {
                            let mut progress = state.cursor_setup.lock();
                            if let Some(sign_in) = progress.sign_in.as_mut().filter(|sign_in| sign_in.generation == generation) {
                                sign_in.message = Some(message);
                            }
                        }
                    }
                }
            }
            signed_in
        }
    };
    let finished = async { tokio::join!(read_stdout, read_stderr, child.wait()) };
    let (error, succeeded) = tokio::select! {
        (signed_in, stderr, exit) = finished => {
            if signed_in && exit.as_ref().is_ok_and(|exit| exit.success()) {
                (None, true)
            } else {
                (Some(cursor::setup_error(&stderr)), false)
            }
        }
        _ = canceled => (None, false),
        _ = tokio::time::sleep(SIGN_IN_TIMEOUT) => (Some("Cursor sign-in timed out. Sign in again when you’re ready.".into()), false),
    };
    if succeeded {
        // The sign-in ran in its own process and wrote new credentials: the
        // next chat starts a fresh agent process, live chats keep the old one.
        let settings = state.settings.get();
        let provider = settings.providers.get(&ProviderKind::Cursor).cloned().unwrap_or_default();
        let instance = ProviderInstance { kind: ProviderKind::Cursor, instance: crate::provider_accounts::resolve(&provider, None, None) };
        state.orchestrator.note_terminal_sign_in(&instance);
        state.account_identities.invalidate(&instance);
    }
    // Dropping the child (kill_on_drop) ends a canceled or timed-out sign-in.
    drop(child);
    {
        let mut progress = state.cursor_setup.lock();
        if progress.sign_in.as_ref().is_some_and(|sign_in| sign_in.generation == generation) {
            progress.sign_in = None;
            progress.error = error;
        }
    }
    state.provider_catalogs.invalidate().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_automatic_update_shows_as_installing_and_its_failure_as_details() {
        assert_eq!(update_view(None), (false, None));
        assert_eq!(update_view(Some(cursor::Update::Running)), (true, None));
        assert_eq!(update_view(Some(cursor::Update::Failed("npm ERR!".into()))), (false, Some("npm ERR!".into())));
    }

    #[test]
    fn a_progress_line_is_one_clipped_plain_line() {
        assert_eq!(progress_line("  Verifying\n  your   account  ").as_deref(), Some("Verifying your account"));
        assert_eq!(progress_line("   \n "), None);
        assert_eq!(progress_line(&"x".repeat(300)).map(|line| line.chars().count()), Some(160));
        // The daemon's own words never send a watching client to its browser.
        assert!(!SIGN_IN_STARTING.contains("browser"));
        assert!(!SIGN_IN_WAITING.contains("your browser"));
    }

    #[test]
    fn reads_the_sdk_account_without_credentials() {
        assert_eq!(account(&json!({"status": "logged-in", "email": "a@b.c"})), (CursorAccount::SignedIn, Some("a@b.c".into())));
        assert_eq!(account(&json!({"status": "logged-in", "email": ""})), (CursorAccount::SignedIn, None));
        assert_eq!(account(&json!({"status": "logged-out"})), (CursorAccount::SignedOut, None));
        assert_eq!(account(&json!({"status": "api-key", "source": "CURSOR_API_KEY"})), (CursorAccount::ApiKey, None));
        assert_eq!(account(&json!({})), (CursorAccount::Unknown, None));
    }
}
