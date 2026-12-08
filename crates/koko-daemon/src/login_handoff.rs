//! Authorize-only sign-in for another machine (accounts spec, "Authorize-only sign-in").
//!
//! Claude Code (`claude auth login`: `http://localhost:<port>/callback`) and Codex (`codex login`:
//! `http://127.0.0.1:1455/auth/callback`) finish a browser sign-in when the browser comes back to a
//! loopback address **on their own machine**. When that machine is not the one with the browser:
//!
//! 1. The machine being signed in runs the unmodified harness behind the URL shim (`account_login`), which
//!    reports the page; [`loopback_redirect`] reads its `redirect_uri` and `state`, and the login shows a
//!    `handoff`.
//! 2. The desktop asks the daemon on its own computer for `providers.accounts.login.handoff`. That daemon
//!    reads the page with `peer.accounts.login.peek`, listens on the same loopback port here for a short
//!    while, and gives the page back to be opened in this computer's browser.
//! 3. The browser comes back here. Only a request to the harness's path carrying the page's `state` is
//!    taken; its path and query go to the other machine with `peer.accounts.login.callback`, which checks
//!    them again and [`replay`]s them to the waiting harness on its own `127.0.0.1:<port>`.
//!
//! The PKCE verifier and the tokens never leave the machine being signed in. A port that is busy here
//! fails the handoff (`NOT_AVAILABLE`), and the client falls back to a code.
//!
//! Sign-in cards (`koko_request_login`) use the same catch for developer CLIs whose page comes back to a
//! loopback port (`wrangler login`, `gcloud auth login`): `requests.login.handoff` here, `peer.requests.login.peek`
//! and `peer.requests.login.callback` there ([`Source::Request`]). The port and `state` are read from the page,
//! never from a per-CLI table; a page without `state` is matched on its path and port alone.
//!
//! The port is held only while the sign-in can still come back to it: it is let go when the redirect
//! arrives, when the sign-in ends on the other machine (asked every [`WATCH_EVERY`]), when the client
//! cancels (`providers.accounts.login.handoff.cancel`), when another handoff or a local Codex sign-in
//! needs the port, and at the latest after [`LISTEN_FOR`].

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Result, anyhow, ensure};
use axum::extract::State;
use axum::http::{StatusCode, Uri, header};
use axum::response::{Html, IntoResponse, Response};
use chrono::Utc;
use koko_protocol::methods::*;
use koko_protocol::{RpcError, codes};
use tokio_util::sync::CancellationToken;

use crate::orchestrator::remote_delegation::{CallFailure, RemoteHub};
use crate::state::AppState;

/// How long this computer listens for the browser at most.
const LISTEN_FOR: Duration = Duration::from_secs(10 * 60);
/// How often the machine being signed in is asked whether the sign-in still waits.
const WATCH_EVERY: Duration = Duration::from_secs(2);
/// The port Codex's browser sign-in always comes back to.
pub const CODEX_CALLBACK_PORT: u16 = 1455;
/// How long a port that was just let go may take to be free again.
const FREE_WAIT: Duration = Duration::from_secs(2);
/// How long the waiting harness may take to answer the replayed redirect.
const REPLAY_WAIT: Duration = Duration::from_secs(20);
/// The longest redirect taken (path and query).
const MAX_REDIRECT: usize = 8192;

/// The loopback redirect of a sign-in page and its OAuth `state`, when the page sends the browser back to
/// a loopback address (`localhost`, `127.0.0.1`, `[::1]`) with a port.
pub fn loopback_redirect(page: &str) -> Option<(LoginHandoff, String)> {
    let (handoff, state) = loopback_callback(page)?;
    Some((handoff, state.filter(|state| !state.is_empty())?))
}

/// The loopback redirect of a CLI's sign-in page, with its `state` when the page has one. The redirect is
/// the page's `redirect_uri` (or `redirect_url`, `callback_url`): `http`, a loopback host and a port.
pub fn loopback_callback(page: &str) -> Option<(LoginHandoff, Option<String>)> {
    let page = reqwest::Url::parse(page).ok()?;
    if page.scheme() != "https" {
        return None;
    }
    let query = |name: &str| page.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    let redirect = ["redirect_uri", "redirect_url", "callback_url"].into_iter().find_map(query)?;
    let redirect = reqwest::Url::parse(&redirect).ok()?;
    if redirect.scheme() != "http" || !is_loopback(&redirect) || redirect.query().is_some() {
        return None;
    }
    let state = match query("state") {
        Some(state) if state.len() > 1024 => return None,
        state => state.filter(|state| !state.is_empty()),
    };
    Some((LoginHandoff { port: redirect.port()?, path: redirect.path().to_string() }, state))
}

fn is_loopback(url: &reqwest::Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

/// Whether `path_and_query` is the harness's redirect for this page: its path, with the page's `state`
/// (any query when the page had none).
pub fn check_redirect(handoff: &LoginHandoff, state: &str, path_and_query: &str) -> Result<()> {
    ensure!(path_and_query.len() <= MAX_REDIRECT, "The sign-in redirect is too long.");
    let url =
        reqwest::Url::parse(&format!("http://localhost{path_and_query}")).map_err(|_| anyhow!("The sign-in redirect isn't valid."))?;
    ensure!(url.path() == handoff.path, "That isn't this sign-in's redirect.");
    if !state.is_empty() {
        let given = url.query_pairs().find(|(key, _)| key == "state").map(|(_, value)| value.into_owned());
        ensure!(given.as_deref() == Some(state), "The sign-in redirect is for another sign-in. Start again.");
    }
    Ok(())
}

/// The path and query of an address the user pasted from the browser (`requests.act` `callback`), once it
/// is the redirect this sign-in waits for: `http` on a loopback host, the page's port and path, its `state`.
pub fn pasted_redirect(handoff: &LoginHandoff, state: &str, pasted: &str) -> Result<String> {
    let url = reqwest::Url::parse(pasted.trim()).map_err(|_| anyhow!("Paste the whole address from the browser's address bar."))?;
    ensure!(
        url.scheme() == "http" && is_loopback(&url),
        "That isn't the address the sign-in page ended on. Paste the one that starts with http://localhost."
    );
    ensure!(
        url.port() == Some(handoff.port),
        "That address is for another sign-in. Paste the one that starts with http://localhost:{}.",
        handoff.port
    );
    let path_and_query = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_string(),
    };
    check_redirect(handoff, state, &path_and_query)?;
    Ok(path_and_query)
}

/// Send the redirect to the harness waiting on this machine's loopback `port`, as the browser would have.
pub async fn replay(port: u16, path_and_query: &str) -> Result<PeerLoginCallbackResult> {
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(REPLAY_WAIT).no_proxy().build()?;
    // `localhost` may be either family; the harness listens on one of them.
    for host in ["127.0.0.1", "[::1]"] {
        match client.get(format!("http://{host}:{port}{path_and_query}")).header(header::HOST, format!("localhost:{port}")).send().await {
            Ok(response) => {
                let location = response
                    .headers()
                    .get(header::LOCATION)
                    .and_then(|value| value.to_str().ok())
                    .filter(|location| location.starts_with("https://"))
                    .map(str::to_string);
                return Ok(PeerLoginCallbackResult { status: response.status().as_u16(), location });
            }
            Err(_) => continue,
        }
    }
    Err(anyhow!("The sign-in on this machine stopped waiting for the browser. Start again."))
}

// ---- the computer with the browser ----

/// One handoff listening here.
struct Listening {
    login_id: String,
    done: CancellationToken,
}

/// The handoffs listening here, by port: a new one for a port replaces the one that held it.
fn running() -> std::sync::MutexGuard<'static, HashMap<u16, Listening>> {
    static RUNNING: OnceLock<Mutex<HashMap<u16, Listening>>> = OnceLock::new();
    RUNNING.get_or_init(Default::default).lock().unwrap_or_else(|error| error.into_inner())
}

/// Whether a handoff listens on `port` here. Tests ask this registry rather than the socket: another
/// test process can bind a port the moment this one lets go of it (macOS hands ephemeral ports out in order).
#[cfg(test)]
pub(crate) fn listening(port: u16) -> bool {
    running().get(&port).is_some_and(|listening| !listening.done.is_cancelled())
}

/// Stop the handoff listening on `port`, if any, and wait until the port is free again.
pub async fn release_port(port: u16) {
    let Some(previous) = running().remove(&port) else { return };
    previous.done.cancel();
    let until = tokio::time::Instant::now() + FREE_WAIT;
    while (held(("127.0.0.1", port)).await || held(("::1", port)).await) && tokio::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Whether something still listens there (a machine without that address family doesn't).
async fn held(address: (&str, u16)) -> bool {
    matches!(tokio::net::TcpListener::bind(address).await, Err(error) if error.kind() == std::io::ErrorKind::AddrInUse)
}

/// `providers.accounts.login.handoff.cancel`: let go of the port this sign-in's handoff holds.
pub async fn cancel(login_id: &str) {
    let ports: Vec<u16> = running().iter().filter(|(_, listening)| listening.login_id == login_id).map(|(port, _)| *port).collect();
    for port in ports {
        release_port(port).await;
    }
}

/// What the handoff signs in on the other machine: an account (`providers.accounts.login.*`) or a sign-in
/// card's CLI (`koko_request_login`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    Account,
    Request,
    /// A page row (`koko open-url`); the id is `<thread_id>/<request_id>`.
    Browser,
}

impl Source {
    fn peek(self, id: &str) -> Result<(&'static str, serde_json::Value), RpcError> {
        let params = match self {
            Source::Account => serde_json::to_value(PeerLoginPeekParams { login_id: id.to_string() }),
            Source::Request => serde_json::to_value(PeerRequestsLoginPeekParams { approval_id: approval_id(id)? }),
            Source::Browser => {
                let (thread_id, request_id) = browser_id(id)?;
                serde_json::to_value(PeerBrowserPeekParams { thread_id, request_id })
            }
        };
        Ok((self.peek_method(), params.map_err(RpcError::internal)?))
    }

    fn peek_method(self) -> &'static str {
        match self {
            Source::Account => PeerAccountsLoginPeek::NAME,
            Source::Request => PeerRequestsLoginPeek::NAME,
            Source::Browser => PeerBrowserPeek::NAME,
        }
    }

    fn callback(self, id: &str, path_and_query: String) -> Result<(&'static str, serde_json::Value), RpcError> {
        Ok(match self {
            Source::Account => (
                PeerAccountsLoginCallback::NAME,
                serde_json::to_value(PeerLoginCallbackParams { login_id: id.to_string(), path_and_query }).map_err(RpcError::internal)?,
            ),
            Source::Request => (
                PeerRequestsLoginCallback::NAME,
                serde_json::to_value(PeerRequestsLoginCallbackParams { approval_id: approval_id(id)?, path_and_query })
                    .map_err(RpcError::internal)?,
            ),
            Source::Browser => {
                let (thread_id, request_id) = browser_id(id)?;
                (
                    PeerBrowserCallback::NAME,
                    serde_json::to_value(PeerBrowserCallbackParams { thread_id, request_id, path_and_query })
                        .map_err(RpcError::internal)?,
                )
            }
        })
    }

    /// The page and redirect, as the other machine reported them, still agree.
    fn agrees(self, peek: &PeerLoginPeek) -> bool {
        match self {
            Source::Account => loopback_redirect(&peek.url) == Some((peek.handoff.clone(), peek.state.clone())),
            Source::Request | Source::Browser => {
                let state = (!peek.state.is_empty()).then(|| peek.state.clone());
                loopback_callback(&peek.url) == Some((peek.handoff.clone(), state))
            }
        }
    }
}

/// The handoff id of a page row: `<thread_id>/<request_id>`.
pub fn browser_handoff_id(thread_id: koko_protocol::ThreadId, request_id: uuid::Uuid) -> String {
    format!("{thread_id}/{request_id}")
}

fn browser_id(id: &str) -> Result<(koko_protocol::ThreadId, uuid::Uuid), RpcError> {
    let missing = || RpcError::invalid_params("That page isn't in the chat anymore.");
    let (thread, request) = id.split_once('/').ok_or_else(missing)?;
    Ok((thread.parse().map_err(|_| missing())?, request.parse().map_err(|_| missing())?))
}

fn approval_id(id: &str) -> Result<koko_protocol::ApprovalId, RpcError> {
    id.parse().map_err(|_| RpcError::invalid_params("That sign-in card doesn't exist."))
}

struct Catch {
    source: Source,
    hub: Arc<dyn RemoteHub>,
    machine_id: String,
    machine_name: String,
    login_id: String,
    handoff: LoginHandoff,
    state: String,
    done: CancellationToken,
}

fn failure(code: i32, message: impl Into<String>) -> RpcError {
    RpcError::new(code, message.into())
}

/// `providers.accounts.login.handoff`.
pub async fn start(state: &AppState, params: AccountLoginHandoffParams) -> Result<AccountLoginHandoffResult, RpcError> {
    let hub = state
        .orchestrator
        .remote_hub()
        .cloned()
        .ok_or_else(|| failure(codes::NOT_AVAILABLE, "This daemon cannot reach other machines."))?;
    if params.machine_id == hub.self_id() {
        return Err(RpcError::invalid_params("This computer signs in with its browser directly; no handoff is needed."));
    }
    start_with(hub, Source::Account, params, LISTEN_FOR, WATCH_EVERY).await
}

/// `requests.login.handoff`: the same catch for a sign-in card's CLI on another machine.
pub async fn start_request(state: &AppState, params: RequestsLoginHandoffParams) -> Result<AccountLoginHandoffResult, RpcError> {
    let hub = state
        .orchestrator
        .remote_hub()
        .cloned()
        .ok_or_else(|| failure(codes::NOT_AVAILABLE, "This daemon cannot reach other machines."))?;
    if params.machine_id == hub.self_id() {
        return Err(RpcError::invalid_params("This computer signs in with its browser directly; no handoff is needed."));
    }
    let params = AccountLoginHandoffParams { machine_id: params.machine_id, login_id: params.approval_id.to_string() };
    start_with(hub, Source::Request, params, LISTEN_FOR, WATCH_EVERY).await
}

/// `browser.handoff`: the same catch for a page row (`koko open-url`) on another machine, started when
/// the user presses Open here.
pub async fn start_browser(state: &AppState, params: BrowserHandoffParams) -> Result<AccountLoginHandoffResult, RpcError> {
    let hub = state
        .orchestrator
        .remote_hub()
        .cloned()
        .ok_or_else(|| failure(codes::NOT_AVAILABLE, "This daemon cannot reach other machines."))?;
    if params.machine_id == hub.self_id() {
        return Err(RpcError::invalid_params("The page comes back to this computer by itself; no handoff is needed."));
    }
    let login_id = browser_handoff_id(params.thread_id, params.request_id);
    start_with(hub, Source::Browser, AccountLoginHandoffParams { machine_id: params.machine_id, login_id }, LISTEN_FOR, WATCH_EVERY).await
}

pub(crate) async fn start_with(
    hub: Arc<dyn RemoteHub>,
    source: Source,
    params: AccountLoginHandoffParams,
    listen_for: Duration,
    watch_every: Duration,
) -> Result<AccountLoginHandoffResult, RpcError> {
    let machine_name = hub.target(&params.machine_id).map_or_else(|| "the other machine".to_string(), |target| target.name);
    let (method, peek_params) = source.peek(&params.login_id)?;
    let peek = hub.call(&params.machine_id, method, peek_params).await.map_err(|error| match error {
        CallFailure::Remote(error) if error.code == codes::METHOD_NOT_FOUND => {
            failure(codes::NOT_AVAILABLE, format!("{machine_name} needs a newer Koko to sign in this way. Use a code instead."))
        }
        CallFailure::Remote(error) => RpcError::invalid_params(error.message),
        other => failure(codes::NOT_AVAILABLE, other.to_string()),
    })?;
    let peek: PeerLoginPeek =
        serde_json::from_value(peek).map_err(|error| RpcError::invalid_params(format!("The sign-in answer is unreadable: {error}")))?;
    if !source.agrees(&peek) {
        return Err(RpcError::invalid_params("This sign-in doesn't come back to its machine. Use a code instead."));
    }
    let port = peek.handoff.port;
    let busy = || {
        failure(
            codes::NOT_AVAILABLE,
            format!(
                "Port {port} is in use on this computer, so the sign-in can't come back to {machine_name} through it. Use a code instead."
            ),
        )
    };
    // An earlier handoff of this sign-in, or of another one on the same port, lets go first.
    cancel(&params.login_id).await;
    release_port(port).await;
    let v4 = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.map_err(|_| busy())?;
    let v6 = tokio::net::TcpListener::bind(("::1", port)).await.ok();

    let done = CancellationToken::new();
    if let Some(previous) = running().insert(port, Listening { login_id: params.login_id.clone(), done: done.clone() }) {
        previous.done.cancel();
    }
    let until = (Utc::now() + chrono::Duration::from_std(listen_for).unwrap_or_default()).min(peek.expires_at);
    let watched = (hub.clone(), params.machine_id.clone());
    let catch = Arc::new(Catch {
        source,
        hub,
        machine_id: params.machine_id,
        machine_name,
        login_id: params.login_id.clone(),
        handoff: peek.handoff,
        state: peek.state,
        done: done.clone(),
    });
    let app = axum::Router::new().fallback(catch_redirect).with_state(catch);
    let wait = (until - Utc::now()).to_std().unwrap_or_default();
    for listener in std::iter::once(v4).chain(v6) {
        let (app, done) = (app.clone(), done.clone());
        tokio::spawn(async move {
            let stop = async move {
                tokio::select! {
                    _ = done.cancelled() => {}
                    _ = tokio::time::sleep(wait) => {}
                }
            };
            let _ = axum::serve(listener, app).with_graceful_shutdown(stop).await;
        });
    }
    let login_id = params.login_id;
    tokio::spawn(async move {
        watch(watched.0, source, &watched.1, &login_id, &done, wait, watch_every).await;
        done.cancel();
        let mut running = running();
        if running.get(&port).is_some_and(|listening| listening.login_id == login_id && listening.done.is_cancelled()) {
            running.remove(&port);
        }
    });
    Ok(AccountLoginHandoffResult { url: peek.url, expires_at: until })
}

/// Return once the handoff has nothing left to wait for: it was taken or cancelled, its time is up, or
/// the sign-in ended on its machine. A machine that can't be reached for a moment keeps the handoff.
async fn watch(
    hub: Arc<dyn RemoteHub>,
    source: Source,
    machine_id: &str,
    login_id: &str,
    done: &CancellationToken,
    wait: Duration,
    every: Duration,
) {
    let deadline = tokio::time::sleep(wait);
    let ended = async {
        loop {
            tokio::time::sleep(every).await;
            let Ok((method, params)) = source.peek(login_id) else { break };
            match hub.call(machine_id, method, params).await {
                // "This sign-in isn't waiting for the browser" or "has ended".
                Err(CallFailure::Remote(error)) if error.code == codes::INVALID_PARAMS => break,
                Err(CallFailure::Gone(_)) => break,
                _ => {}
            }
        }
    };
    tokio::select! {
        _ = done.cancelled() => {}
        _ = deadline => {}
        _ = ended => {}
    }
}

fn page(status: StatusCode, title: &str, body: &str) -> Response {
    let escape = |text: &str| text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let html = format!(
        "<!doctype html><meta charset=utf-8><title>{}</title><body style=\"font:16px system-ui;margin:4em auto;max-width:32em\"><h1 style=\"font-size:1.3em\">{}</h1><p>{}</p>",
        escape(title),
        escape(title),
        escape(body)
    );
    (status, Html(html)).into_response()
}

async fn catch_redirect(State(catch): State<Arc<Catch>>, uri: Uri) -> Response {
    let path_and_query = uri.path_and_query().map(|part| part.as_str().to_string()).unwrap_or_else(|| uri.path().to_string());
    if uri.path() != catch.handoff.path {
        return StatusCode::NOT_FOUND.into_response();
    }
    if check_redirect(&catch.handoff, &catch.state, &path_and_query).is_err() {
        return page(StatusCode::BAD_REQUEST, "This isn't the sign-in Koko is waiting for", "Go back to Koko and start the sign-in again.");
    }
    // One redirect is all a sign-in takes: stop listening whatever the answer.
    catch.done.cancel();
    let answer = match catch.source.callback(&catch.login_id, path_and_query) {
        Ok((method, params)) => catch.hub.call(&catch.machine_id, method, params).await,
        Err(error) => Err(CallFailure::Remote(error)),
    };
    match answer.map(serde_json::from_value::<PeerLoginCallbackResult>) {
        Ok(Ok(PeerLoginCallbackResult { location: Some(location), .. })) => {
            (StatusCode::FOUND, [(header::LOCATION, location)]).into_response()
        }
        Ok(Ok(result)) if result.status < 400 => {
            page(StatusCode::OK, &format!("Signed in on {}", catch.machine_name), "You can close this tab and go back to Koko.")
        }
        Ok(Ok(result)) => page(
            StatusCode::BAD_GATEWAY,
            &format!("{} didn't take the sign-in", catch.machine_name),
            &format!("It answered with status {}. Go back to Koko and try again.", result.status),
        ),
        Ok(Err(error)) => {
            page(StatusCode::BAD_GATEWAY, "The sign-in answer is unreadable", &format!("{error}. Go back to Koko and try again."))
        }
        Err(error) => page(
            StatusCode::BAD_GATEWAY,
            &format!("Couldn't hand the sign-in to {}", catch.machine_name),
            &format!("{error}. Go back to Koko and try again."),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestrator::remote_delegation::RemoteTarget;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn the_loopback_redirect_and_state_are_read_from_the_page() {
        let claude =
            "https://claude.com/cai/oauth/authorize?code=true&client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback&state=abc";
        assert_eq!(loopback_redirect(claude), Some((LoginHandoff { port: 54321, path: "/callback".into() }, "abc".into())));
        let codex = "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=s1";
        assert_eq!(loopback_redirect(codex).unwrap().0, LoginHandoff { port: 1455, path: "/auth/callback".into() });
        // A hosted callback (paste code), a non-loopback host or no state is no handoff.
        assert!(
            loopback_redirect("https://claude.com/a?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=s")
                .is_none()
        );
        assert!(loopback_redirect("https://x.test/a?redirect_uri=http%3A%2F%2Fevil.test%3A1%2Fcb&state=s").is_none());
        assert!(loopback_redirect("https://x.test/a?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcb").is_none());
        assert!(loopback_redirect("http://x.test/a?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcb&state=s").is_none());
    }

    #[test]
    fn only_the_harness_path_with_the_page_state_is_taken() {
        let handoff = LoginHandoff { port: 1, path: "/callback".into() };
        assert!(check_redirect(&handoff, "abc", "/callback?code=c&state=abc").is_ok());
        assert!(check_redirect(&handoff, "abc", "/callback?code=c&state=other").is_err());
        assert!(check_redirect(&handoff, "abc", "/callback?code=c").is_err());
        assert!(check_redirect(&handoff, "abc", "/elsewhere?state=abc").is_err());
        assert!(check_redirect(&handoff, "abc", &format!("/callback?state=abc&x={}", "a".repeat(9000))).is_err());
    }

    /// A harness waiting for its redirect: answers one request with a redirect to its "signed in" page and
    /// reports the request line it got.
    async fn fake_harness() -> (u16, tokio::sync::oneshot::Receiver<String>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = vec![0u8; 4096];
            let read = socket.read(&mut buffer).await.unwrap();
            let request = String::from_utf8_lossy(&buffer[..read]).lines().next().unwrap_or_default().to_string();
            let _ = socket
                .write_all(
                    b"HTTP/1.1 302 Found\r\nLocation: https://claude.com/oauth/success\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            let _ = tx.send(request);
        });
        (port, rx)
    }

    #[tokio::test]
    async fn the_replay_reaches_the_waiting_harness_and_brings_back_its_page() {
        let (port, request) = fake_harness().await;
        let answer = replay(port, "/callback?code=c&state=abc").await.unwrap();
        assert_eq!(answer.status, 302);
        assert_eq!(answer.location.as_deref(), Some("https://claude.com/oauth/success"));
        assert_eq!(request.await.unwrap(), "GET /callback?code=c&state=abc HTTP/1.1");
    }

    /// The machine being signed in, as a hub sees it: answers peek with a page that comes back to `port`, and
    /// the callback by replaying to the fake harness on `harness`.
    struct OtherMachine {
        port: u16,
        harness: u16,
        /// The page's `state`; empty for a CLI page that has none.
        state: &'static str,
        calls: Mutex<Vec<String>>,
        /// The sign-in stopped waiting there (finished, failed or cancelled).
        ended: std::sync::atomic::AtomicBool,
    }

    impl OtherMachine {
        fn new(port: u16, harness: u16) -> Arc<Self> {
            Arc::new(Self { port, harness, state: "abc", calls: Mutex::new(Vec::new()), ended: Default::default() })
        }
    }

    #[async_trait::async_trait]
    impl RemoteHub for OtherMachine {
        fn self_id(&self) -> String {
            "here".into()
        }
        fn self_name(&self) -> String {
            "Mac".into()
        }
        fn resolve(&self, _query: &str) -> Result<RemoteTarget, String> {
            Err("none".into())
        }
        fn target(&self, _id: &str) -> Option<RemoteTarget> {
            None
        }
        fn targets(&self) -> Vec<RemoteTarget> {
            Vec::new()
        }
        async fn call(&self, _target: &str, method: &str, params: serde_json::Value) -> Result<serde_json::Value, CallFailure> {
            self.calls.lock().unwrap().push(method.to_string());
            let handoff = LoginHandoff { port: self.port, path: "/callback".into() };
            match method {
                PeerAccountsLoginPeek::NAME | PeerRequestsLoginPeek::NAME if self.ended.load(std::sync::atomic::Ordering::SeqCst) => {
                    Err(CallFailure::Remote(RpcError::invalid_params("This sign-in isn't waiting for the browser. Start again.")))
                }
                PeerAccountsLoginPeek::NAME | PeerRequestsLoginPeek::NAME => Ok(serde_json::to_value(PeerLoginPeek {
                    url: format!(
                        "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A{}%2Fcallback{}",
                        self.port,
                        if self.state.is_empty() { String::new() } else { format!("&state={}", self.state) }
                    ),
                    handoff,
                    state: self.state.into(),
                    expires_at: Utc::now() + chrono::Duration::minutes(10),
                })
                .unwrap()),
                PeerAccountsLoginCallback::NAME | PeerRequestsLoginCallback::NAME => {
                    let path_and_query = params["path_and_query"].as_str().unwrap_or_default().to_string();
                    let params = PeerLoginCallbackParams { login_id: String::new(), path_and_query };
                    check_redirect(&handoff, self.state, &params.path_and_query)
                        .map_err(|error| CallFailure::Remote(RpcError::invalid_params(error.to_string())))?;
                    let answer = replay(self.harness, &params.path_and_query)
                        .await
                        .map_err(|error| CallFailure::Remote(RpcError::invalid_params(error.to_string())))?;
                    Ok(serde_json::to_value(answer).unwrap())
                }
                _ => Err(CallFailure::Remote(RpcError::method_not_found(method))),
            }
        }
        fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
            tokio::sync::broadcast::channel(1).1
        }
        fn kick(&self) {}
        async fn kicked(&self) {}
        fn shutdown(&self) -> CancellationToken {
            CancellationToken::new()
        }
    }

    async fn free_port() -> u16 {
        tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap().local_addr().unwrap().port()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_browser_here_signs_in_the_other_machine() {
        let (harness, request) = fake_harness().await;
        let port = free_port().await;
        let other = OtherMachine::new(port, harness);
        let params = AccountLoginHandoffParams { machine_id: "vps".into(), login_id: "l1".into() };
        let result =
            start_with(other.clone(), Source::Account, params.clone(), Duration::from_secs(30), Duration::from_secs(30)).await.unwrap();
        assert!(result.url.starts_with("https://claude.com/"));
        let browser = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy().build().unwrap();
        // A stray request (another page, the wrong state) is not forwarded.
        let stray = browser.get(format!("http://127.0.0.1:{port}/callback?code=c&state=nope")).send().await.unwrap();
        assert_eq!(stray.status(), 400);
        assert_eq!(browser.get(format!("http://127.0.0.1:{port}/favicon.ico")).send().await.unwrap().status(), 404);
        // The real redirect goes to the other machine's harness, and the browser lands on its page.
        let back = browser.get(format!("http://127.0.0.1:{port}/callback?code=c&state=abc")).send().await.unwrap();
        assert_eq!(back.status(), 302);
        assert_eq!(back.headers()[header::LOCATION], "https://claude.com/oauth/success");
        assert_eq!(request.await.unwrap(), "GET /callback?code=c&state=abc HTTP/1.1");
        assert_eq!(
            *other.calls.lock().unwrap(),
            vec![PeerAccountsLoginPeek::NAME.to_string(), PeerAccountsLoginCallback::NAME.to_string()]
        );
        // The port is let go once the sign-in came back.
        let mut free = false;
        for _ in 0..100 {
            if tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_ok() {
                free = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(free, "the handoff stopped listening");
    }

    fn handoff(login_id: &str) -> AccountLoginHandoffParams {
        AccountLoginHandoffParams { machine_id: "vps".into(), login_id: login_id.into() }
    }

    async fn becomes_free(port: u16) -> bool {
        for _ in 0..150 {
            if tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_ok() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_port_is_let_go_when_the_sign_in_ends_on_its_machine() {
        let port = free_port().await;
        let other = OtherMachine::new(port, 1);
        start_with(other.clone(), Source::Account, handoff("ends"), Duration::from_secs(60), Duration::from_millis(20)).await.unwrap();
        assert!(tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_err(), "held while the sign-in waits");
        // Finished, failed or cancelled there.
        other.ended.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(becomes_free(port).await, "let go once the sign-in stopped waiting");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn cancelling_a_handoff_frees_its_port_before_it_answers() {
        let port = free_port().await;
        let other = OtherMachine::new(port, 1);
        start_with(other, Source::Account, handoff("closed"), Duration::from_secs(60), Duration::from_secs(60)).await.unwrap();
        // Another sign-in's cancel leaves it alone.
        cancel("someone-else").await;
        assert!(tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_err());
        cancel("closed").await;
        assert!(tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_ok(), "free as soon as cancel answers");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_new_handoff_for_the_same_port_replaces_the_old_one() {
        let (harness, request) = fake_harness().await;
        let port = free_port().await;
        let first = OtherMachine::new(port, 1);
        start_with(first.clone(), Source::Account, handoff("first"), Duration::from_secs(60), Duration::from_secs(60)).await.unwrap();
        let second = OtherMachine::new(port, harness);
        start_with(second.clone(), Source::Account, handoff("second"), Duration::from_secs(60), Duration::from_secs(60))
            .await
            .expect("the first one lets go of the port");
        let browser = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy().build().unwrap();
        let back = browser.get(format!("http://127.0.0.1:{port}/callback?code=c&state=abc")).send().await.unwrap();
        assert_eq!(back.status(), 302);
        request.await.unwrap();
        assert_eq!(*first.calls.lock().unwrap(), vec![PeerAccountsLoginPeek::NAME.to_string()], "nothing reaches the old sign-in");
        assert!(second.calls.lock().unwrap().contains(&PeerAccountsLoginCallback::NAME.to_string()));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_local_sign_in_takes_the_port_back() {
        let port = free_port().await;
        start_with(OtherMachine::new(port, 1), Source::Account, handoff("yields"), Duration::from_secs(60), Duration::from_secs(60))
            .await
            .unwrap();
        release_port(port).await;
        assert!(tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_ok());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_busy_port_here_fails_the_handoff_so_the_client_uses_a_code() {
        let taken = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = taken.local_addr().unwrap().port();
        let other = OtherMachine::new(port, 1);
        let params = AccountLoginHandoffParams { machine_id: "vps".into(), login_id: "l2".into() };
        let error = start_with(other, Source::Account, params, Duration::from_secs(5), Duration::from_secs(5)).await.unwrap_err();
        assert_eq!(error.code, codes::NOT_AVAILABLE);
        assert!(error.message.contains("Use a code instead"), "{}", error.message);
    }

    #[test]
    fn a_cli_page_comes_back_with_or_without_state() {
        let wrangler = "https://dash.cloudflare.com/oauth2/auth?response_type=code&client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A8976%2Foauth%2Fcallback&scope=a&state=s9&code_challenge=x";
        assert_eq!(loopback_callback(wrangler), Some((LoginHandoff { port: 8976, path: "/oauth/callback".into() }, Some("s9".into()))));
        let gcloud = "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A8085%2F";
        assert_eq!(loopback_callback(gcloud), Some((LoginHandoff { port: 8085, path: "/".into() }, None)));
        // Account sign-ins still need a state.
        assert!(loopback_redirect(gcloud).is_none());
        // Device and hosted pages don't come back to a loopback port.
        assert!(loopback_callback("https://github.com/login/device").is_none());
        assert!(loopback_callback("https://x.test/a?redirect_uri=https%3A%2F%2Fapp.test%2Fcb").is_none());
        assert!(loopback_callback("https://x.test/a?redirect_uri=http%3A%2F%2Flocalhost%2Fcb").is_none(), "no port");
    }

    #[test]
    fn a_pasted_address_is_taken_only_when_it_is_this_sign_ins_loopback_redirect() {
        let handoff = LoginHandoff { port: 8976, path: "/oauth/callback".into() };
        assert_eq!(
            pasted_redirect(&handoff, "s9", " http://localhost:8976/oauth/callback?code=c&state=s9 ").unwrap(),
            "/oauth/callback?code=c&state=s9"
        );
        assert!(pasted_redirect(&handoff, "s9", "http://127.0.0.1:8976/oauth/callback?code=c&state=s9").is_ok());
        assert!(pasted_redirect(&handoff, "s9", "http://[::1]:8976/oauth/callback?code=c&state=s9").is_ok());
        // Another host, scheme, port, path or state is refused, and nothing is sent.
        assert!(pasted_redirect(&handoff, "s9", "http://evil.test:8976/oauth/callback?code=c&state=s9").is_err());
        assert!(pasted_redirect(&handoff, "s9", "http://192.168.1.4:8976/oauth/callback?code=c&state=s9").is_err());
        assert!(pasted_redirect(&handoff, "s9", "https://localhost:8976/oauth/callback?code=c&state=s9").is_err());
        assert!(pasted_redirect(&handoff, "s9", "file:///oauth/callback?state=s9").is_err());
        assert!(pasted_redirect(&handoff, "s9", "http://localhost:22/oauth/callback?code=c&state=s9").is_err());
        assert!(pasted_redirect(&handoff, "s9", "http://localhost/oauth/callback?code=c&state=s9").is_err());
        assert!(pasted_redirect(&handoff, "s9", "http://localhost:8976/admin?state=s9").is_err());
        assert!(pasted_redirect(&handoff, "s9", "http://localhost:8976/oauth/callback?code=c&state=other").is_err());
        assert!(pasted_redirect(&handoff, "s9", "not a url").is_err());
        // A page without state: path and port decide.
        assert!(pasted_redirect(&handoff, "", "http://localhost:8976/oauth/callback?code=c").is_ok());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_sign_in_card_without_state_takes_one_redirect_to_its_path_then_lets_go() {
        let (harness, request) = fake_harness().await;
        let port = free_port().await;
        let other = Arc::new(OtherMachine { port, harness, state: "", calls: Mutex::new(Vec::new()), ended: Default::default() });
        let card = uuid::Uuid::now_v7();
        let params = AccountLoginHandoffParams { machine_id: "fedora".into(), login_id: card.to_string() };
        start_with(other.clone(), Source::Request, params, Duration::from_secs(30), Duration::from_secs(30)).await.unwrap();
        let browser = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy().build().unwrap();
        assert_eq!(browser.get(format!("http://127.0.0.1:{port}/elsewhere?code=c")).send().await.unwrap().status(), 404);
        let back = browser.get(format!("http://127.0.0.1:{port}/callback?code=c")).send().await.unwrap();
        assert_eq!(back.status(), 302);
        assert_eq!(request.await.unwrap(), "GET /callback?code=c HTTP/1.1");
        assert_eq!(
            *other.calls.lock().unwrap(),
            vec![PeerRequestsLoginPeek::NAME.to_string(), PeerRequestsLoginCallback::NAME.to_string()],
            "the card's own peer methods, not the account ones"
        );
        assert!(becomes_free(port).await, "one redirect is all it takes");
    }
}
