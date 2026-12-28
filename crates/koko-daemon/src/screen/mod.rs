//! Remote control: which paired device may see and use this computer's screen, and the one connection there is.
//!
//! What this computer allows is decided at this computer. Only its own desktop app (`auth::is_bootstrap`) turns remote
//! control on, answers a device that asks, and lets one in for good. While a device is connected nothing can be
//! allowed at all: that device has the mouse, so a click on Allow would be its own. Every call checks again that the
//! device still has its access.

mod helper;
mod route;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::{DateTime, Utc};
use koko_protocol::methods::ComputerPermission;
use koko_protocol::rpc::{Problem, ProblemKind};
use koko_protocol::{
    MAX_SCREEN_INPUTS, MAX_SCREEN_TEXT, RpcError, SCREEN_HOLD_MS, Scope, ScreenAccess, ScreenAllowParams, ScreenAnswer, ScreenAnswerParams,
    ScreenClipboardParams, ScreenClipboardResult, ScreenDevice, ScreenEnd, ScreenFrameParams, ScreenFrameResult, ScreenInput,
    ScreenInputParams, ScreenPicture, ScreenSession, ScreenSessionParams, ScreenState, ScreenStatus, ScreenTile, ScreenVisit, codes,
};
use koko_screen::Readiness;
use koko_screen::wire::{Frame, Order};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, watch};
use uuid::Uuid;

use crate::auth::{Principal, PrincipalKind, is_bootstrap};
use crate::state::AppState;
use helper::{Gone, Helper, Launcher};
pub use route::Route;

const TARGET: &str = "koko::screen";
const META_KEY: &str = "screen_control";
/// How long someone at the computer has to answer.
const ANSWER_WAIT: Duration = Duration::from_secs(60);
/// An answer sooner than this was a click meant for something else.
const ANSWER_FLOOR: Duration = crate::computer::ANSWER_FLOOR;
/// How long a device may be silent before its connection ends: enough for a phone to change networks.
const LOST_AFTER: Duration = Duration::from_secs(20);
/// Without mouse or keys for this long the connection ends. Watching alone is allowed for longer.
const IDLE_AFTER: Duration = Duration::from_secs(30 * 60);
const WATCH_IDLE_AFTER: Duration = Duration::from_secs(4 * 60 * 60);
/// After a no, a device waits this long before it can ask again, twice as long each time.
const ASK_AGAIN: Duration = Duration::from_secs(30);
const ASK_AGAIN_AT_MOST: Duration = Duration::from_secs(60 * 60);
/// How long what the system allows is remembered; a settings page asks again and again.
const READINESS_FOR: Duration = Duration::from_secs(2);
const MAX_DEVICES: usize = 50;
const MAX_VISITS: usize = 20;
const MAX_ENDED: usize = 8;
/// Largest side a viewer can ask for.
const MAX_ROOM: u32 = 16_384;

/// What is kept: what this computer allows, the devices it knows and who was here.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Allowed {
    enabled: bool,
    watch_only: bool,
    open_routes: bool,
    devices: Vec<Device>,
    visits: Vec<ScreenVisit>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Device {
    key: String,
    name: String,
    always: bool,
    last_at: DateTime<Utc>,
}

struct Session {
    id: Uuid,
    key: String,
    token_id: Uuid,
    name: String,
    control: bool,
    started_at: DateTime<Utc>,
    asked: Instant,
    phase: Phase,
    /// The display being shown, which mouse and keys are for.
    display: Option<u32>,
    /// Requests for a picture being held now.
    held: usize,
    last_seen: Instant,
    last_input: Instant,
    /// Changes when the phase does.
    turn: watch::Sender<()>,
}

enum Phase {
    Asking,
    /// Said yes; the helper is putting up its notice.
    Starting,
    Live(Arc<Helper>),
}

#[derive(Clone)]
struct Ended {
    id: Uuid,
    token_id: Uuid,
    end: ScreenEnd,
    problem: Option<String>,
}

#[derive(Default)]
struct Inner {
    allowed: Option<Allowed>,
    session: Option<Session>,
    ended: VecDeque<Ended>,
    /// Devices that were told no: how often, and until when they wait.
    refused: HashMap<String, (u32, Instant)>,
    readiness: Option<(Instant, Readiness)>,
}

pub struct Screens {
    inner: Mutex<Inner>,
    changed: broadcast::Sender<()>,
    launcher: Mutex<Launcher>,
}

impl Default for Screens {
    fn default() -> Self {
        Self {
            inner: Mutex::default(),
            changed: broadcast::channel(16).0,
            launcher: Mutex::new(Arc::new(|name, control| Box::pin(Helper::start(name, control)))),
        }
    }
}

/// Every lock here is held for a few statements and never across an await.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Who calls, and over what.
#[derive(Clone, Copy)]
pub struct Caller<'a> {
    pub principal: &'a Principal,
    pub route: Route,
}

fn refusal(title: &str, hint: impl Into<String>) -> RpcError {
    let hint = hint.into();
    let problem = Problem::new(ProblemKind::Permission, hint.clone()).with_copy(title, hint.clone());
    RpcError::new(codes::FORBIDDEN, hint).with_problem(&problem)
}

fn unavailable(title: &str, hint: impl Into<String>) -> RpcError {
    let hint = hint.into();
    let problem = Problem::new(ProblemKind::Internal, hint.clone()).with_copy(title, hint.clone());
    RpcError::new(codes::NOT_AVAILABLE, hint).with_problem(&problem)
}

fn conflict(title: &str, hint: impl Into<String>) -> RpcError {
    let hint = hint.into();
    let problem = Problem::new(ProblemKind::Conflict, hint.clone()).with_copy(title, hint.clone());
    RpcError::new(codes::CONFLICT, hint).with_problem(&problem)
}

fn over() -> RpcError {
    RpcError::new(codes::NOT_FOUND, "This remote control connection has ended.")
}

impl Screens {
    /// Bumped when what the computer's own app shows changes. Its receivers are that app's connections.
    pub fn subscribe(&self) -> broadcast::Receiver<()> {
        self.changed.subscribe()
    }

    #[cfg(test)]
    fn use_launcher(&self, launcher: Launcher, readiness: Readiness) {
        *lock(&self.launcher) = launcher;
        lock(&self.inner).readiness = Some((Instant::now() + Duration::from_secs(3600), readiness));
    }
}

/// What this computer allows, read once from the store.
fn loaded<'a>(state: &AppState, allowed: &'a mut Option<Allowed>) -> &'a mut Allowed {
    allowed.get_or_insert_with(|| {
        let saved = state.store.meta_get(META_KEY).ok().flatten();
        // Unreadable means nothing is allowed.
        saved.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    })
}

fn change_allowed(state: &AppState, inner: &mut Inner, what: impl FnOnce(&mut Allowed)) {
    let allowed = loaded(state, &mut inner.allowed);
    what(allowed);
    let saved = serde_json::to_string(allowed).map_err(anyhow::Error::from).and_then(|text| state.store.meta_set(META_KEY, &text));
    if let Err(error) = saved {
        tracing::warn!(target: TARGET, %error, "what remote control allows could not be saved");
    }
}

/// What a device is remembered by. A token paired here stands for itself. One that another machine asked for is made
/// anew on every visit, so there it is the device it names together with that machine.
fn device_key(state: &AppState, principal: &Principal) -> String {
    match state.store.token_origin(principal.token_id).ok().flatten() {
        Some(koko_store::TokenOrigin { device_id: Some(device), issued_via: Some(via), .. }) => format!("device:{device}:{via}"),
        _ => format!("token:{}", principal.token_id),
    }
}

/// Whether the device may connect at all, before anyone is asked. The other side has its own name for this computer, so
/// none of these says one.
fn may(caller: Caller<'_>, allowed: &Allowed) -> Result<(), &'static str> {
    let principal = caller.principal;
    if principal.kind != PrincipalKind::Device || principal.allowed_projects.is_some() || !principal.has(Scope::TerminalOperate) {
        return Err(
            "Only devices paired as Operator or Admin can connect. Pair this one again from Settings, Paired devices, in Koko on that computer.",
        );
    }
    if !allowed.enabled {
        return Err("Remote control is off there. Turn it on in Koko on that computer, in Settings, Remote control.");
    }
    if !allowed.open_routes && !caller.route.is_closed() {
        return Err(match caller.route {
            Route::Through => {
                "This device reaches that computer through another machine, which could see the screen. Connect both over Tailscale, or allow this in Koko there, in Settings, Remote control."
            }
            _ => {
                "This network connection isn't encrypted. Connect both over Tailscale, or allow this in Koko on that computer, in Settings, Remote control."
            }
        });
    }
    Ok(())
}

async fn readiness(state: &AppState) -> Readiness {
    let known = lock(&state.screens.inner).readiness.clone();
    if let Some((_, readiness)) =
        known.filter(|(at, _)| at.checked_duration_since(Instant::now()).is_some() || at.elapsed() < READINESS_FOR)
    {
        return readiness;
    }
    keep_readiness(state, helper::readiness().await)
}

fn keep_readiness(state: &AppState, readiness: anyhow::Result<Readiness>) -> Readiness {
    let readiness = readiness.unwrap_or_else(|error| {
        tracing::warn!(target: TARGET, %error, "could not find out whether this screen can be shown");
        Readiness {
            unsupported: Some("Koko couldn't check this computer's screen. Restart Koko here and try again.".into()),
            screen_recording: ComputerPermission::Unknown,
            accessibility: ComputerPermission::Unknown,
        }
    });
    lock(&state.screens.inner).readiness = Some((Instant::now(), readiness.clone()));
    readiness
}

/// Why this computer's screen cannot be shown or used right now.
fn not_ready(readiness: &Readiness, control: bool) -> Option<String> {
    if let Some(reason) = &readiness.unsupported {
        return Some(reason.clone());
    }
    if readiness.screen_recording == ComputerPermission::Missing {
        return Some("macOS doesn't let Koko record this screen yet. Allow it at that Mac, in Settings, Remote control.".into());
    }
    if control && readiness.accessibility == ComputerPermission::Missing {
        return Some("macOS doesn't let Koko use the mouse and keyboard yet. Allow it at that Mac, in Settings, Remote control.".into());
    }
    None
}

pub async fn status(state: &AppState, caller: Caller<'_>) -> ScreenStatus {
    let own = is_bootstrap(state, caller.principal);
    let readiness = readiness(state).await;
    let key = device_key(state, caller.principal);
    let mut inner = lock(&state.screens.inner);
    let allowed = loaded(state, &mut inner.allowed).clone();
    let missing = not_ready(&readiness, !allowed.watch_only);
    let (access, reason) = if own {
        (ScreenAccess::Own, readiness.unsupported.clone())
    } else {
        match may(caller, &allowed) {
            Err(reason) => (ScreenAccess::Refused, Some(reason.into())),
            Ok(()) if missing.is_some() => (ScreenAccess::Refused, missing),
            Ok(()) if allowed.devices.iter().any(|device| device.always && device.key == key) => (ScreenAccess::Allowed, None),
            Ok(()) => (ScreenAccess::Ask, None),
        }
    };
    // A device that may not connect learns no more than that.
    let sees_session = own || access != ScreenAccess::Refused;
    ScreenStatus {
        supported: readiness.unsupported.is_none(),
        enabled: allowed.enabled,
        access,
        reason,
        watch_only: allowed.watch_only,
        open_routes: allowed.open_routes,
        screen_recording: readiness.screen_recording,
        accessibility: readiness.accessibility,
        platform: std::env::consts::OS.into(),
        session: inner.session.as_ref().filter(|_| sees_session).map(|session| session.shown(caller.principal.token_id, own)),
        devices: if own { allowed.devices.iter().map(Device::shown).collect() } else { Vec::new() },
        visits: if own { allowed.visits } else { Vec::new() },
    }
}

impl Device {
    fn shown(&self) -> ScreenDevice {
        ScreenDevice { id: self.key.clone(), name: self.name.clone(), always: self.always, last_at: self.last_at }
    }
}

impl Session {
    fn shown(&self, token_id: Uuid, own: bool) -> ScreenSession {
        let yours = self.token_id == token_id;
        ScreenSession {
            id: self.id,
            // Who else is connected is the computer's own business.
            name: if own || yours { self.name.clone() } else { "Another device".into() },
            state: if matches!(self.phase, Phase::Live(_)) { ScreenState::Live } else { ScreenState::Asking },
            control: self.control,
            started_at: self.started_at,
            yours,
        }
    }
}

fn require_own(state: &AppState, principal: &Principal) -> Result<(), RpcError> {
    if is_bootstrap(state, principal) {
        return Ok(());
    }
    Err(refusal("Only at that computer", "What remote control allows can only be changed in Koko on the computer itself."))
}

/// `screen.allow`: what this computer allows. Taking away works at any time and ends what is no longer allowed.
pub async fn allow(state: &AppState, caller: Caller<'_>, params: ScreenAllowParams) -> Result<ScreenStatus, RpcError> {
    require_own(state, caller.principal)?;
    {
        let mut inner = lock(&state.screens.inner);
        let live = inner.session.as_ref().is_some_and(|session| !matches!(session.phase, Phase::Asking));
        let now = loaded(state, &mut inner.allowed).clone();
        let more = (params.enabled == Some(true) && !now.enabled)
            || (params.watch_only == Some(false) && now.watch_only)
            || (params.open_routes == Some(true) && !now.open_routes);
        if live && more {
            // The click may come from the device that is connected.
            return Err(conflict("Stop remote control first", "Nothing more can be allowed while a device is connected."));
        }
        change_allowed(state, &mut inner, |allowed| {
            allowed.enabled = params.enabled.unwrap_or(allowed.enabled);
            allowed.watch_only = params.watch_only.unwrap_or(allowed.watch_only);
            allowed.open_routes = params.open_routes.unwrap_or(allowed.open_routes);
            if let Some(forget) = &params.forget {
                allowed.devices.retain(|device| device.key != *forget);
            }
        });
        let less = params.enabled == Some(false)
            || (params.watch_only == Some(true) && inner.session.as_ref().is_some_and(|session| session.control))
            || (params.open_routes == Some(false) && now.open_routes)
            || params.forget.as_ref().is_some_and(|forget| inner.session.as_ref().is_some_and(|session| session.key == *forget));
        if less {
            finish(state, &mut inner, ScreenEnd::Revoked, None);
        }
    }
    if params.enabled.is_some() || params.open_routes.is_some() || params.watch_only.is_some() {
        tracing::info!(target: TARGET, enabled = ?params.enabled, open_routes = ?params.open_routes, watch_only = ?params.watch_only, "what remote control allows changed");
    }
    let _ = state.screens.changed.send(());
    Ok(status(state, caller).await)
}

/// `screen.grant`: start the system's own permission prompts.
pub async fn grant(state: &AppState, caller: Caller<'_>) -> Result<ScreenStatus, RpcError> {
    require_own(state, caller.principal)?;
    keep_readiness(state, helper::ask_permission().await);
    Ok(status(state, caller).await)
}

/// `screen.start`: connect, or ask to.
pub async fn start(state: &AppState, caller: Caller<'_>) -> Result<ScreenSession, RpcError> {
    let principal = caller.principal;
    if is_bootstrap(state, principal) {
        return Err(refusal("This is that computer", "A computer can't control itself."));
    }
    let readiness = readiness(state).await;
    let key = device_key(state, principal);
    let (id, always) = {
        let mut inner = lock(&state.screens.inner);
        let allowed = loaded(state, &mut inner.allowed).clone();
        may(caller, &allowed).map_err(|reason| refusal("Can't connect", reason))?;
        if let Some(reason) = not_ready(&readiness, !allowed.watch_only) {
            return Err(unavailable("Can't connect", reason));
        }
        match &inner.session {
            Some(session) if session.key != key => {
                return Err(conflict("Someone else is connected", "Another device is using that computer right now."));
            }
            // The same device again: from another window, or after its app was closed.
            Some(_) => finish(state, &mut inner, ScreenEnd::Left, None),
            None => {}
        }
        let always = allowed.devices.iter().any(|device| device.always && device.key == key);
        let now = Instant::now();
        if !always {
            if let Some((_, until)) = inner.refused.get(&key).filter(|(_, until)| *until > now) {
                let wait = (*until - now).as_secs().max(1);
                let wait = if wait > 90 { format!("{} minutes", wait.div_ceil(60)) } else { format!("{wait} seconds") };
                return Err(refusal("They said no", format!("You can ask again in {wait}.")));
            }
            if state.screens.changed.receiver_count() == 0 {
                return Err(unavailable(
                    "Nobody can answer there",
                    "Koko isn't open on that computer. Open it there and allow this device, then connect again.",
                ));
            }
        }
        let session = Session {
            id: Uuid::now_v7(),
            key: key.clone(),
            token_id: principal.token_id,
            name: principal.label.clone(),
            control: !allowed.watch_only,
            started_at: Utc::now(),
            asked: now,
            phase: if always { Phase::Starting } else { Phase::Asking },
            display: None,
            held: 0,
            last_seen: now,
            last_input: now,
            turn: watch::channel(()).0,
        };
        let id = session.id;
        tracing::info!(target: TARGET, device = %session.name, always, control = session.control, "a device asked for remote control");
        inner.session = Some(session);
        remember(state, &mut inner, &key, &principal.label, false);
        (id, always)
    };
    tokio::spawn(watch_over(state.clone(), id));
    let _ = state.screens.changed.send(());
    if always {
        launch(state, id).await?;
    }
    let inner = lock(&state.screens.inner);
    inner.session.as_ref().filter(|session| session.id == id).map(|session| session.shown(principal.token_id, false)).ok_or_else(over)
}

/// Note a device's visit, newest first, and that it may come in from now on.
fn remember(state: &AppState, inner: &mut Inner, key: &str, name: &str, always: bool) {
    change_allowed(state, inner, |allowed| {
        let before = allowed.devices.iter().position(|device| device.key == key).map(|at| allowed.devices.remove(at));
        let always = always || before.is_some_and(|device| device.always);
        allowed.devices.insert(0, Device { key: key.into(), name: name.into(), always, last_at: Utc::now() });
        // The ones that may come in stay, however long ago they did.
        while allowed.devices.len() > MAX_DEVICES {
            let Some(at) = allowed.devices.iter().rposition(|device| !device.always) else { break };
            allowed.devices.remove(at);
        }
    });
}

/// `screen.answer`: someone at the computer said yes or no.
pub async fn answer(state: &AppState, caller: Caller<'_>, params: ScreenAnswerParams) -> Result<ScreenStatus, RpcError> {
    require_own(state, caller.principal)?;
    {
        let mut inner = lock(&state.screens.inner);
        let Some(session) = inner.session.as_mut().filter(|session| session.id == params.session_id) else { return Err(over()) };
        if !matches!(session.phase, Phase::Asking) {
            return Err(RpcError::new(codes::ALREADY_RESOLVED, "This was already answered."));
        }
        let key = session.key.clone();
        if params.answer == ScreenAnswer::Deny {
            let refused = inner.refused.entry(key).or_insert((0, Instant::now()));
            let wait = ASK_AGAIN.saturating_mul(1 << refused.0.min(10)).min(ASK_AGAIN_AT_MOST);
            *refused = (refused.0 + 1, Instant::now() + wait);
            finish(state, &mut inner, ScreenEnd::Denied, None);
        } else {
            if session.asked.elapsed() < ANSWER_FLOOR {
                return Err(conflict("Too quick", "This came up just now. Look at who is asking, then answer."));
            }
            session.phase = Phase::Starting;
            let name = session.name.clone();
            inner.refused.remove(&key);
            if params.answer == ScreenAnswer::Always {
                tracing::info!(target: TARGET, device = %name, "a device may use remote control without asking from now on");
                remember(state, &mut inner, &key, &name, true);
            }
        }
    }
    let _ = state.screens.changed.send(());
    if params.answer != ScreenAnswer::Deny {
        launch(state, params.session_id).await?;
    }
    Ok(status(state, caller).await)
}

/// Start the helper for a session that was let in. In a task of its own: whoever asked for it may go away meanwhile.
async fn launch(state: &AppState, id: Uuid) -> Result<(), RpcError> {
    let state = state.clone();
    let begun = tokio::spawn(async move { begin(&state, id).await }).await;
    begun.unwrap_or_else(|error| Err(unavailable("Couldn't show the screen", error.to_string())))
}

async fn begin(state: &AppState, id: Uuid) -> Result<(), RpcError> {
    let launched = {
        let inner = lock(&state.screens.inner);
        let session = inner.session.as_ref().filter(|session| session.id == id).ok_or_else(over)?;
        let launcher = lock(&state.screens.launcher).clone();
        launcher(session.name.clone(), session.control)
    };
    let started = launched.await;
    let mut inner = lock(&state.screens.inner);
    // Ended while the notice went up: the helper goes with `started`.
    let Some(session) = inner.session.as_mut().filter(|session| session.id == id) else { return Err(over()) };
    let result = match started {
        Ok(helper) => {
            let helper = Arc::new(helper);
            tokio::spawn(until_gone(state.clone(), id, helper.gone()));
            session.phase = Phase::Live(helper);
            session.last_seen = Instant::now();
            session.last_input = Instant::now();
            session.turn.send_replace(());
            tracing::info!(target: TARGET, device = %session.name, control = session.control, "remote control started");
            Ok(())
        }
        Err(error) => {
            let message = format!("{error:#}");
            tracing::warn!(target: TARGET, error = %message, "remote control could not start");
            finish(state, &mut inner, ScreenEnd::Failed, Some(message.clone()));
            Err(unavailable("Couldn't show the screen", message))
        }
    };
    drop(inner);
    let _ = state.screens.changed.send(());
    result
}

/// End the session with the helper when Stop is pressed or it fails.
async fn until_gone(state: AppState, id: Uuid, mut gone: watch::Receiver<Option<Gone>>) {
    let why = gone.wait_for(Option::is_some).await.ok().and_then(|gone| gone.clone());
    let (end, problem) = match why {
        Some(Gone::Stopped) => (ScreenEnd::Stopped, None),
        Some(Gone::Failed(message)) => (ScreenEnd::Failed, Some(message)),
        None => return,
    };
    end_session(&state, id, end, problem);
}

/// End session `id`, if it is still the one there is.
fn end_session(state: &AppState, id: Uuid, end: ScreenEnd, problem: Option<String>) {
    {
        let mut inner = lock(&state.screens.inner);
        if inner.session.as_ref().is_none_or(|session| session.id != id) {
            return;
        }
        finish(state, &mut inner, end, problem);
    }
    let _ = state.screens.changed.send(());
}

/// End the session there is. Its helper goes with it: no more pictures and no more input from here on.
fn finish(state: &AppState, inner: &mut Inner, end: ScreenEnd, problem: Option<String>) {
    let Some(session) = inner.session.take() else { return };
    tracing::info!(target: TARGET, device = %session.name, ?end, "remote control ended");
    change_allowed(state, inner, |allowed| {
        let visit = ScreenVisit {
            name: session.name.clone(),
            started_at: session.started_at,
            ended_at: Utc::now(),
            control: session.control,
            ended: end,
        };
        allowed.visits.insert(0, visit);
        allowed.visits.truncate(MAX_VISITS);
    });
    inner.ended.push_front(Ended { id: session.id, token_id: session.token_id, end, problem });
    inner.ended.truncate(MAX_ENDED);
    session.turn.send_replace(());
}

/// Watch over one session until it ends: nobody answers, the device is gone, nobody uses it, or it lost its access.
async fn watch_over(state: AppState, id: Uuid) {
    let mut revoked = state.revoked_tokens.subscribe();
    loop {
        tokio::select! {
            () = state.shutdown.cancelled() => {
                end_session(&state, id, ScreenEnd::Stopped, None);
                return;
            }
            _ = revoked.recv() => {}
            () = tokio::time::sleep(Duration::from_secs(1)) => {}
        }
        let end = {
            let mut inner = lock(&state.screens.inner);
            let Some(session) = inner.session.as_ref().filter(|session| session.id == id) else { return };
            let (asking, live) = (matches!(session.phase, Phase::Asking), matches!(session.phase, Phase::Live(_)));
            let idle = if session.control { IDLE_AFTER } else { WATCH_IDLE_AFTER };
            let active = state.store.token_is_active(session.token_id).unwrap_or(false);
            if !active {
                Some(ScreenEnd::Revoked)
            } else if asking && session.asked.elapsed() > ANSWER_WAIT {
                Some(ScreenEnd::Unanswered)
            } else if (asking || live) && session.held == 0 && session.last_seen.elapsed() > LOST_AFTER {
                Some(ScreenEnd::Lost)
            } else if live && session.last_input.elapsed() > idle {
                Some(ScreenEnd::Idle)
            } else {
                None
            }
            .inspect(|end| finish(&state, &mut inner, *end, None))
        };
        if end.is_some() {
            let _ = state.screens.changed.send(());
            return;
        }
    }
}

/// The caller's own session, with its access checked again. Losing it ends the session.
fn own_session<'a>(state: &AppState, inner: &'a mut Inner, caller: Caller<'_>, id: Uuid) -> Result<&'a mut Session, RpcError> {
    let Inner { allowed, session, .. } = inner;
    let session = session.as_mut().filter(|session| session.id == id && session.token_id == caller.principal.token_id).ok_or_else(over)?;
    // Another route of the same device is refused, not the session: it may still be open over a private one.
    may(caller, loaded(state, allowed)).map_err(|reason| refusal("Can't connect", reason))?;
    session.last_seen = Instant::now();
    Ok(session)
}

/// Counts a request for a picture that is being held, so a quiet screen is not taken for a lost device.
struct Held<'a> {
    state: &'a AppState,
    id: Uuid,
}

impl<'a> Held<'a> {
    fn count(state: &'a AppState, session: &mut Session) -> Self {
        session.held += 1;
        Self { state, id: session.id }
    }
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        let mut inner = lock(&self.state.screens.inner);
        if let Some(session) = inner.session.as_mut().filter(|session| session.id == self.id) {
            session.held = session.held.saturating_sub(1);
            session.last_seen = Instant::now();
        }
    }
}

/// `screen.frame`: the next picture, or what became of the session.
pub async fn frame(state: &AppState, caller: Caller<'_>, params: ScreenFrameParams) -> Result<ScreenFrameResult, RpcError> {
    let (held, helper, control, mut turn) = {
        let mut inner = lock(&state.screens.inner);
        if let Some(ended) = ended(&inner, caller, params.session_id) {
            return Ok(ended);
        }
        let session = own_session(state, &mut inner, caller, params.session_id)?;
        session.display = params.display.or(session.display);
        let helper = if let Phase::Live(helper) = &session.phase { Some(helper.clone()) } else { None };
        let (control, turn) = (session.control, session.turn.subscribe());
        (Held::count(state, session), helper, control, turn)
    };
    let hold = Duration::from_millis(SCREEN_HOLD_MS);
    let answered = match helper {
        // Waiting for an answer at the computer: until there is one.
        None => {
            let _ = tokio::time::timeout(hold, turn.changed()).await;
            None
        }
        Some(helper) => {
            let order = Order::Next {
                after: params.after,
                display: params.display,
                width: params.width.clamp(1, MAX_ROOM),
                height: params.height.clamp(1, MAX_ROOM),
                quality: params.quality,
                wait_ms: SCREEN_HOLD_MS,
            };
            // The session's end drops its helper only once this request lets go of it, so it waits for both.
            tokio::select! {
                answered = tokio::time::timeout(hold + Duration::from_secs(4), helper.next(order)) => Some(answered),
                _ = turn.changed() => None,
            }
        }
    };
    drop(held);
    let inner = lock(&state.screens.inner);
    if let Some(ended) = ended(&inner, caller, params.session_id) {
        return Ok(ended);
    }
    let session = inner.session.as_ref().filter(|session| session.id == params.session_id).ok_or_else(over)?;
    let shown = if matches!(session.phase, Phase::Live(_)) { ScreenState::Live } else { ScreenState::Asking };
    drop(inner);
    let empty = ScreenFrameResult {
        state: Some(shown),
        ended: None,
        control,
        displays: Vec::new(),
        picture: None,
        pointer: None,
        covered: false,
        problem: None,
    };
    match answered {
        None => Ok(empty),
        Some(Ok(Ok((frame, body)))) => Ok(told(empty, frame, &body)),
        // The helper is just gone; the next request learns why.
        Some(Ok(Err(error))) => Err(unavailable("Couldn't show the screen", format!("{error:#}"))),
        Some(Err(_)) => {
            end_session(state, params.session_id, ScreenEnd::Failed, Some("the screen helper does not answer".into()));
            Err(unavailable("Couldn't show the screen", "The computer's screen doesn't answer. Connect again."))
        }
    }
}

fn ended(inner: &Inner, caller: Caller<'_>, id: Uuid) -> Option<ScreenFrameResult> {
    let ended = inner.ended.iter().find(|ended| ended.id == id && ended.token_id == caller.principal.token_id)?;
    Some(ScreenFrameResult {
        state: None,
        ended: Some(ended.end),
        control: false,
        displays: Vec::new(),
        picture: None,
        pointer: None,
        covered: false,
        problem: ended.problem.clone(),
    })
}

fn told(empty: ScreenFrameResult, frame: Frame, body: &[u8]) -> ScreenFrameResult {
    let picture = frame.picture.map(|head| {
        let mut rest = body;
        let mut tiles = Vec::with_capacity(head.tiles.len());
        for part in head.tiles {
            let Some((jpeg, after)) = rest.split_at_checked(part.bytes) else { break };
            rest = after;
            tiles.push(ScreenTile { x: part.x, y: part.y, width: part.width, height: part.height, data: B64.encode(jpeg) });
        }
        ScreenPicture { seq: head.seq, display: head.display, width: head.width, height: head.height, whole: head.whole, tiles }
    });
    ScreenFrameResult { displays: frame.displays, picture, pointer: frame.pointer, covered: frame.covered, problem: frame.problem, ..empty }
}

/// The caller's live session that may use the mouse and keyboard.
fn controlled(state: &AppState, caller: Caller<'_>, id: Uuid) -> Result<(Arc<Helper>, Option<u32>), RpcError> {
    let mut inner = lock(&state.screens.inner);
    let session = own_session(state, &mut inner, caller, id)?;
    if !session.control {
        return Err(refusal("Watching only", "This computer lets devices watch, not control."));
    }
    let Phase::Live(helper) = &session.phase else { return Err(over()) };
    let found = (helper.clone(), session.display);
    session.last_input = Instant::now();
    Ok(found)
}

/// `screen.input`: mouse and keys, in the order they came. Errors never repeat what was typed.
pub async fn input(state: &AppState, caller: Caller<'_>, params: ScreenInputParams) -> Result<(), RpcError> {
    if params.events.len() > MAX_SCREEN_INPUTS {
        return Err(RpcError::invalid_params(format!("at most {MAX_SCREEN_INPUTS} events at once")));
    }
    for event in &params.events {
        let fine = match event {
            ScreenInput::Move { x, y } | ScreenInput::Press { x, y, .. } | ScreenInput::Release { x, y, .. } => {
                x.is_finite() && y.is_finite()
            }
            ScreenInput::Wheel { x, y, dx, dy, .. } => [x, y, dx, dy].iter().all(|number| number.is_finite()),
            ScreenInput::Key { key, .. } => key.len() <= 16,
            ScreenInput::Text { text } => text.chars().count() <= MAX_SCREEN_TEXT,
        };
        if !fine {
            return Err(RpcError::invalid_params("an event that cannot be used"));
        }
    }
    let (helper, display) = controlled(state, caller, params.session_id)?;
    if let Err(error) = helper.input(display, params.events).await {
        end_session(state, params.session_id, ScreenEnd::Failed, Some(format!("{error:#}")));
        return Err(over());
    }
    Ok(())
}

/// `screen.clipboard`: put text on this computer's clipboard, or read it.
pub async fn clipboard(state: &AppState, caller: Caller<'_>, params: ScreenClipboardParams) -> Result<ScreenClipboardResult, RpcError> {
    controlled(state, caller, params.session_id)?;
    match params.text {
        Some(text) => {
            state.network.clipboard.set(&text).await?;
            Ok(ScreenClipboardResult { text: None })
        }
        None => match state.network.clipboard.get().await {
            Ok(found) => Ok(ScreenClipboardResult { text: Some(found.text) }),
            Err(error) if error.code == codes::NOT_FOUND => Ok(ScreenClipboardResult { text: None }),
            Err(error) => Err(error),
        },
    }
}

/// `screen.stop`: the device leaves, or someone at the computer ends it.
pub fn stop(state: &AppState, caller: Caller<'_>, params: ScreenSessionParams) -> Result<(), RpcError> {
    let own = is_bootstrap(state, caller.principal);
    let end = {
        let inner = lock(&state.screens.inner);
        match inner.session.as_ref().filter(|session| session.id == params.session_id) {
            Some(_) if own => ScreenEnd::Stopped,
            Some(session) if session.token_id == caller.principal.token_id => ScreenEnd::Left,
            // Gone already, or somebody else's: nothing to end either way.
            _ => return Ok(()),
        }
    };
    end_session(state, params.session_id, end, None);
    Ok(())
}
