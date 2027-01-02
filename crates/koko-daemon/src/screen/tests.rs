use koko_protocol::{ClientRole, ScreenButton, ScreenQuality};
use koko_screen::wire::{Head, News, Part, pack};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

use super::*;

/// Stands in for the helper process: answers each request with the next picture, and says what it was told to do.
struct Fake {
    acts: mpsc::UnboundedReceiver<Order>,
    /// What the notice's Stop button and a broken screen say.
    news: mpsc::UnboundedSender<News>,
}

struct World {
    state: AppState,
    fakes: mpsc::UnboundedReceiver<(String, bool, Fake)>,
    own: Principal,
    /// Keeps "Koko is open there" true.
    app: Option<broadcast::Receiver<()>>,
    _dir: crate::network::testutil::TempDir,
}

fn ready() -> Readiness {
    Readiness { unsupported: None, screen_recording: ComputerPermission::Granted, accessibility: ComputerPermission::Granted }
}

fn world() -> World {
    let dir = crate::network::testutil::TempDir::new("screen");
    let paths = crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap();
    let state = AppState::initialize_in_memory(&paths).unwrap();
    state.network.clipboard.use_memory();
    let (sender, fakes) = mpsc::unbounded_channel();
    let launcher: Launcher = Arc::new(move |name, control| {
        let sender = sender.clone();
        Box::pin(async move {
            let (orders, theirs) = tokio::io::duplex(64 * 1024);
            let (mut mine, answers) = tokio::io::duplex(64 * 1024);
            let (acts, taken) = mpsc::unbounded_channel();
            let (news, mut said) = mpsc::unbounded_channel::<News>();
            tokio::spawn(async move {
                let mut lines = BufReader::new(theirs).lines();
                let mut seq = 0;
                loop {
                    let answer = tokio::select! {
                        line = lines.next_line() => match line.ok().flatten().map(|line| serde_json::from_str::<Order>(&line).unwrap()) {
                            Some(Order::Start { .. }) => pack(&News::Ready, b""),
                            Some(Order::Next { .. }) => {
                                seq += 1;
                                let tile = Part { x: 0, y: 0, width: 4, height: 4, bytes: 3 };
                                let picture = Head { seq, display: 1, width: 4, height: 4, whole: true, tiles: vec![tile] };
                                pack(&News::Frame(Frame { picture: Some(picture), ..Frame::default() }), b"abc")
                            }
                            Some(act) => {
                                let _ = acts.send(act);
                                continue;
                            }
                            None => return,
                        },
                        Some(news) = said.recv() => pack(&news, b""),
                    };
                    if mine.write_all(&answer.unwrap()).await.is_err() {
                        return;
                    }
                }
            });
            let _ = sender.send((name.clone(), control, Fake { acts: taken, news }));
            Helper::over(orders, answers, name, control).await
        })
    });
    state.screens.use_launcher(launcher, ready());
    let own = Principal { token_id: state.bootstrap_token_id, ..device_like("Koko") };
    let app = Some(state.screens.subscribe());
    World { state, fakes, own, app, _dir: dir }
}

fn device_like(label: &str) -> Principal {
    Principal {
        token_id: Uuid::now_v7(),
        label: label.into(),
        scopes: ClientRole::Admin.scopes().to_vec(),
        kind: PrincipalKind::Device,
        role: Some(ClientRole::Admin),
        expires_at: None,
        allowed_machines: None,
        allowed_projects: None,
    }
}

fn at<'a>(principal: &'a Principal, route: Route) -> Caller<'a> {
    Caller { principal, route }
}

fn from(principal: &Principal) -> Caller<'_> {
    at(principal, Route::Private)
}

impl World {
    /// A paired device whose token the store knows.
    fn device(&self, label: &str) -> Principal {
        let device = device_like(label);
        let hash = crate::auth::hash(&crate::auth::generate());
        self.state.store.token_insert_with(device.token_id, &hash, label, &device.scopes, device.role, None, None, None).unwrap();
        device
    }

    async fn turn_on(&self) {
        allow(&self.state, from(&self.own), ScreenAllowParams { enabled: Some(true), ..Default::default() }).await.unwrap();
    }

    async fn say(&self, id: Uuid, answer: ScreenAnswer) -> Result<ScreenStatus, RpcError> {
        // The answer floor.
        tokio::time::sleep(Duration::from_millis(800)).await;
        super::answer(&self.state, from(&self.own), ScreenAnswerParams { session_id: id, answer }).await
    }

    /// Let a device in once.
    async fn connect(&mut self, device: &Principal) -> (Uuid, Fake) {
        let session = start(&self.state, from(device)).await.unwrap();
        self.say(session.id, ScreenAnswer::Once).await.unwrap();
        let (_, _, fake) = self.fakes.recv().await.unwrap();
        (session.id, fake)
    }

    async fn look(&self, device: &Principal, id: Uuid) -> Result<ScreenFrameResult, RpcError> {
        frame(&self.state, from(device), look_params(id)).await
    }
}

fn look_params(session_id: Uuid) -> ScreenFrameParams {
    ScreenFrameParams { session_id, after: None, display: Some(1), width: 800, height: 600, quality: ScreenQuality::Auto }
}

fn typed(session_id: Uuid, text: &str) -> ScreenInputParams {
    ScreenInputParams { session_id, events: vec![ScreenInput::Text { text: text.into() }] }
}

#[tokio::test]
async fn it_is_off_until_the_computer_itself_turns_it_on() {
    let world = world();
    let phone = world.device("Phone");
    let seen = status(&world.state, from(&phone)).await;
    assert!(!seen.enabled && seen.access == ScreenAccess::Refused && seen.reason.unwrap().contains("off"));
    assert_eq!(start(&world.state, from(&phone)).await.unwrap_err().code, codes::FORBIDDEN);
    // A paired device can neither turn it on nor answer, whatever scopes it claims.
    let mut greedy = phone.clone();
    greedy.scopes = Scope::ALL.to_vec();
    let on = ScreenAllowParams { enabled: Some(true), ..Default::default() };
    assert_eq!(allow(&world.state, from(&greedy), on).await.unwrap_err().code, codes::FORBIDDEN);
    let yes = ScreenAnswerParams { session_id: Uuid::now_v7(), answer: ScreenAnswer::Always };
    assert_eq!(super::answer(&world.state, from(&greedy), yes).await.unwrap_err().code, codes::FORBIDDEN);
    assert_eq!(grant(&world.state, from(&greedy)).await.unwrap_err().code, codes::FORBIDDEN);

    world.turn_on().await;
    assert_eq!(status(&world.state, from(&phone)).await.access, ScreenAccess::Ask);
    assert_eq!(status(&world.state, from(&world.own)).await.access, ScreenAccess::Own);
    assert_eq!(start(&world.state, from(&world.own)).await.unwrap_err().code, codes::FORBIDDEN, "not itself");
}

#[tokio::test]
async fn only_devices_with_full_access_over_a_closed_route_may_ask() {
    let world = world();
    world.turn_on().await;
    let mut agent = world.device("Agents only");
    agent.scopes = ClientRole::Agent.scopes().to_vec();
    assert_eq!(status(&world.state, from(&agent)).await.access, ScreenAccess::Refused);
    assert_eq!(start(&world.state, from(&agent)).await.unwrap_err().code, codes::FORBIDDEN);
    let mut restricted = world.device("One project");
    restricted.allowed_projects = Some(vec!["p".into()]);
    assert_eq!(start(&world.state, from(&restricted)).await.unwrap_err().code, codes::FORBIDDEN);
    let mut machine = world.device("Machine");
    machine.kind = PrincipalKind::Machine { machine_id: "m".into(), origin_ip: "127.0.0.1".parse().unwrap() };
    assert_eq!(start(&world.state, from(&machine)).await.unwrap_err().code, codes::FORBIDDEN);

    let phone = world.device("Phone");
    for route in [Route::Network, Route::Through] {
        assert_eq!(start(&world.state, at(&phone, route)).await.unwrap_err().code, codes::FORBIDDEN, "{route:?}");
    }
    let open = ScreenAllowParams { open_routes: Some(true), ..Default::default() };
    allow(&world.state, from(&world.own), open).await.unwrap();
    assert!(start(&world.state, at(&phone, Route::Network)).await.is_ok());
}

#[tokio::test]
async fn a_device_that_was_let_in_sees_and_controls_and_leaves() {
    let mut world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let session = start(&world.state, from(&phone)).await.unwrap();
    assert_eq!((session.state, session.control, session.yours), (ScreenState::Asking, true, true));
    let seen = status(&world.state, from(&world.own)).await.session.unwrap();
    assert_eq!((seen.name.as_str(), seen.yours), ("Phone", false));

    // It waits; the yes ends the wait.
    let waiting = {
        let (state, phone) = (world.state.clone(), phone.clone());
        tokio::spawn(async move { frame(&state, from(&phone), look_params(session.id)).await })
    };
    assert!(input(&world.state, from(&phone), typed(session.id, "early")).await.is_err(), "not before the yes");
    world.say(session.id, ScreenAnswer::Once).await.unwrap();
    assert_eq!(waiting.await.unwrap().unwrap().state, Some(ScreenState::Live));
    let (name, control, mut fake) = world.fakes.recv().await.unwrap();
    assert_eq!((name.as_str(), control), ("Phone", true));

    let picture = world.look(&phone, session.id).await.unwrap().picture.unwrap();
    assert_eq!((picture.seq, picture.tiles[0].data.as_str()), (1, "YWJj"));
    input(&world.state, from(&phone), typed(session.id, "hi")).await.unwrap();
    assert_eq!(fake.acts.recv().await.unwrap(), Order::Input { display: Some(1), events: vec![ScreenInput::Text { text: "hi".into() }] });
    // The clipboard, both ways.
    let copy = |text: Option<&str>| ScreenClipboardParams { session_id: session.id, text: text.map(Into::into) };
    assert_eq!(clipboard(&world.state, from(&phone), copy(None)).await.unwrap().text, None);
    clipboard(&world.state, from(&phone), copy(Some("pasted"))).await.unwrap();
    assert_eq!(clipboard(&world.state, from(&phone), copy(None)).await.unwrap().text.unwrap(), "pasted");

    stop(&world.state, from(&phone), ScreenSessionParams { session_id: session.id }).unwrap();
    assert_eq!(world.look(&phone, session.id).await.unwrap().ended, Some(ScreenEnd::Left));
    assert!(input(&world.state, from(&phone), typed(session.id, "late")).await.is_err());
    assert_eq!(fake.acts.recv().await, None, "the helper is told to go");
    let seen = status(&world.state, from(&world.own)).await;
    assert_eq!((seen.session, seen.visits.len(), seen.visits[0].ended), (None, 1, ScreenEnd::Left));
    assert!(!seen.devices[0].always);
}

#[tokio::test]
async fn nobody_else_gets_into_a_connection() {
    let mut world = world();
    world.turn_on().await;
    let (phone, laptop) = (world.device("Phone"), world.device("Laptop"));
    let (id, _fake) = world.connect(&phone).await;
    assert_eq!(world.look(&laptop, id).await.unwrap_err().code, codes::NOT_FOUND);
    assert_eq!(input(&world.state, from(&laptop), typed(id, "x")).await.unwrap_err().code, codes::NOT_FOUND);
    assert_eq!(start(&world.state, from(&laptop)).await.unwrap_err().code, codes::CONFLICT);
    stop(&world.state, from(&laptop), ScreenSessionParams { session_id: id }).unwrap();
    assert!(world.look(&phone, id).await.unwrap().ended.is_none(), "another device cannot end it");
    let seen = status(&world.state, from(&laptop)).await;
    assert_eq!(seen.session.unwrap().name, "Another device");
    assert!(seen.devices.is_empty() && seen.visits.is_empty());
    // The same device over an open network is refused while its connection goes on.
    let open = frame(&world.state, at(&phone, Route::Network), look_params(id)).await;
    assert_eq!(open.unwrap_err().code, codes::FORBIDDEN);
    assert!(world.look(&phone, id).await.unwrap().ended.is_none());
}

#[tokio::test]
async fn nothing_more_can_be_allowed_while_a_device_has_the_mouse() {
    let mut world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let (id, _fake) = world.connect(&phone).await;
    let ask = |params: ScreenAllowParams| allow(&world.state, from(&world.own), params);
    assert_eq!(ask(ScreenAllowParams { open_routes: Some(true), ..Default::default() }).await.unwrap_err().code, codes::CONFLICT);
    let again = super::answer(&world.state, from(&world.own), ScreenAnswerParams { session_id: id, answer: ScreenAnswer::Always }).await;
    assert_eq!(again.unwrap_err().code, codes::ALREADY_RESOLVED);
    // Less can, and it ends what is no longer allowed.
    ask(ScreenAllowParams { watch_only: Some(true), ..Default::default() }).await.unwrap();
    assert_eq!(world.look(&phone, id).await.unwrap().ended, Some(ScreenEnd::Revoked));
    ask(ScreenAllowParams { enabled: Some(false), ..Default::default() }).await.unwrap();
    assert_eq!(status(&world.state, from(&phone)).await.access, ScreenAccess::Refused);
}

#[tokio::test]
async fn a_device_that_may_only_watch_cannot_type_or_read_the_clipboard() {
    let mut world = world();
    let on = ScreenAllowParams { enabled: Some(true), watch_only: Some(true), ..Default::default() };
    allow(&world.state, from(&world.own), on).await.unwrap();
    let phone = world.device("Phone");
    let session = start(&world.state, from(&phone)).await.unwrap();
    assert!(!session.control);
    world.say(session.id, ScreenAnswer::Once).await.unwrap();
    let (_, control, _fake) = world.fakes.recv().await.unwrap();
    assert!(!control, "the helper is told too");
    assert!(world.look(&phone, session.id).await.unwrap().picture.is_some());
    assert_eq!(input(&world.state, from(&phone), typed(session.id, "x")).await.unwrap_err().code, codes::FORBIDDEN);
    let copy = ScreenClipboardParams { session_id: session.id, text: None };
    assert_eq!(clipboard(&world.state, from(&phone), copy).await.unwrap_err().code, codes::FORBIDDEN);
}

#[tokio::test]
async fn always_lets_that_device_in_until_it_is_forgotten() {
    let mut world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let session = start(&world.state, from(&phone)).await.unwrap();
    world.say(session.id, ScreenAnswer::Always).await.unwrap();
    world.fakes.recv().await.unwrap();
    stop(&world.state, from(&phone), ScreenSessionParams { session_id: session.id }).unwrap();

    // Koko's window may be closed now: nobody has to answer.
    world.app = None;
    assert_eq!(status(&world.state, from(&phone)).await.access, ScreenAccess::Allowed);
    let session = start(&world.state, from(&phone)).await.unwrap();
    assert_eq!(session.state, ScreenState::Live);
    let laptop = world.device("Laptop");
    assert_eq!(status(&world.state, from(&laptop)).await.access, ScreenAccess::Ask, "only that device");

    let known = status(&world.state, from(&world.own)).await.devices;
    let forget = ScreenAllowParams { forget: Some(known[0].id.clone()), ..Default::default() };
    allow(&world.state, from(&world.own), forget).await.unwrap();
    assert_eq!(world.look(&phone, session.id).await.unwrap().ended, Some(ScreenEnd::Revoked));
    assert_eq!(status(&world.state, from(&phone)).await.access, ScreenAccess::Ask);
    let nobody = start(&world.state, from(&phone)).await.unwrap_err();
    assert_eq!(nobody.code, codes::NOT_AVAILABLE, "nobody there to ask");
}

#[tokio::test]
async fn a_device_that_leaves_while_the_notice_goes_up_leaves_nothing_half_started() {
    let mut world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let session = start(&world.state, from(&phone)).await.unwrap();
    world.say(session.id, ScreenAnswer::Always).await.unwrap();
    let (.., first) = world.fakes.recv().await.unwrap();

    let caller = from(&phone);
    tokio::select! {
        biased;
        ready = start(&world.state, caller) => panic!("it was to leave before the helper was ready: {ready:?}"),
        () = std::future::ready(()) => {}
    }
    drop(first);
    world.fakes.recv().await.unwrap();
    while !status(&world.state, from(&world.own)).await.session.is_some_and(|session| session.state == ScreenState::Live) {
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn what_is_allowed_outlives_a_restart_and_damage_means_nothing_is() {
    let world = world();
    world.turn_on().await;
    let kept = world.state.store.meta_get(META_KEY).unwrap().unwrap();
    assert!(serde_json::from_str::<Allowed>(&kept).unwrap().enabled);
    world.state.store.meta_set(META_KEY, "{broken").unwrap();
    lock(&world.state.screens.inner).allowed = None;
    assert!(!status(&world.state, from(&world.own)).await.enabled);
}

#[tokio::test]
async fn a_no_makes_the_device_wait_and_a_click_too_soon_does_not_count() {
    let world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let session = start(&world.state, from(&phone)).await.unwrap();
    let soon = super::answer(&world.state, from(&world.own), ScreenAnswerParams { session_id: session.id, answer: ScreenAnswer::Once });
    assert_eq!(soon.await.unwrap_err().code, codes::CONFLICT);
    world.say(session.id, ScreenAnswer::Deny).await.unwrap();
    assert_eq!(world.look(&phone, session.id).await.unwrap().ended, Some(ScreenEnd::Denied));
    let again = start(&world.state, from(&phone)).await.unwrap_err();
    assert!(again.message.contains("ask again in"), "{}", again.message);
    assert!(start(&world.state, from(&world.device("Laptop"))).await.is_ok(), "only that device waits");
}

#[tokio::test]
async fn stop_on_the_notice_and_a_helper_that_fails_end_it() {
    let mut world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let (id, fake) = world.connect(&phone).await;
    fake.news.send(News::Stopped).unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(ScreenFrameResult { ended: Some(end), .. }) = world.look(&phone, id).await {
                return end;
            }
            tokio::task::yield_now().await;
        }
    });
    assert_eq!(ended.await.unwrap(), ScreenEnd::Stopped);
    let (id, fake) = world.connect(&phone).await;
    fake.news.send(News::Failed { message: "the display went away".into() }).unwrap();
    let mut gone = world.state.screens.subscribe();
    gone.recv().await.unwrap();
    let last = world.look(&phone, id).await.unwrap();
    assert_eq!((last.ended, last.problem.as_deref()), (Some(ScreenEnd::Failed), Some("the display went away")));
}

#[tokio::test]
async fn a_revoked_device_is_out_at_once() {
    let mut world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let (id, mut fake) = world.connect(&phone).await;
    world.state.store.token_revoke(phone.token_id).unwrap();
    world.state.revoked_tokens.send(phone.token_id).unwrap();
    let gone = tokio::time::timeout(Duration::from_millis(900), fake.acts.recv()).await;
    assert_eq!(gone.expect("before the next tick of the clock"), None);
    assert_eq!(world.look(&phone, id).await.unwrap().ended, Some(ScreenEnd::Revoked));
}

#[tokio::test]
async fn a_silent_or_unused_connection_ends() {
    let mut world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    for (age, end) in [((LOST_AFTER, Duration::ZERO), ScreenEnd::Lost), ((Duration::ZERO, IDLE_AFTER), ScreenEnd::Idle)] {
        let (id, _fake) = world.connect(&phone).await;
        if let Some(session) = lock(&world.state.screens.inner).session.as_mut() {
            session.last_seen = session.last_seen.checked_sub(age.0 + Duration::from_secs(1)).unwrap();
            session.last_input = session.last_input.checked_sub(age.1 + Duration::from_secs(1)).unwrap();
        }
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert_eq!(world.look(&phone, id).await.unwrap().ended, Some(end));
    }
    let asked = start(&world.state, from(&phone)).await.unwrap();
    if let Some(session) = lock(&world.state.screens.inner).session.as_mut() {
        session.asked = session.asked.checked_sub(ANSWER_WAIT + Duration::from_secs(1)).unwrap();
    }
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(world.look(&phone, asked.id).await.unwrap().ended, Some(ScreenEnd::Unanswered));
}

#[tokio::test]
async fn what_the_system_does_not_allow_is_said_before_anyone_is_asked() {
    let world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let missing = Readiness { accessibility: ComputerPermission::Missing, ..ready() };
    lock(&world.state.screens.inner).readiness = Some((Instant::now() + Duration::from_secs(60), missing));
    let seen = status(&world.state, from(&phone)).await;
    assert!(seen.access == ScreenAccess::Refused && seen.reason.unwrap().contains("mouse and keyboard"));
    assert_eq!(start(&world.state, from(&phone)).await.unwrap_err().code, codes::NOT_AVAILABLE);
    // Watching needs no mouse.
    allow(&world.state, from(&world.own), ScreenAllowParams { watch_only: Some(true), ..Default::default() }).await.unwrap();
    assert_eq!(status(&world.state, from(&phone)).await.access, ScreenAccess::Ask);
}

#[tokio::test]
async fn events_that_make_no_sense_are_refused_whole() {
    let mut world = world();
    world.turn_on().await;
    let phone = world.device("Phone");
    let (id, mut fake) = world.connect(&phone).await;
    let press = |x| ScreenInput::Press { x, y: 0.5, button: ScreenButton::Left, count: 1, modifiers: vec![] };
    for events in [
        vec![press(0.5), press(f64::NAN)],
        vec![press(0.5); MAX_SCREEN_INPUTS + 1],
        vec![ScreenInput::Text { text: "x".repeat(MAX_SCREEN_TEXT + 1) }],
        vec![ScreenInput::Key { key: "a very long key name".into(), modifiers: vec![] }],
    ] {
        let sent = input(&world.state, from(&phone), ScreenInputParams { session_id: id, events }).await;
        assert_eq!(sent.unwrap_err().code, codes::INVALID_PARAMS);
    }
    assert!(fake.acts.try_recv().is_err());
}
