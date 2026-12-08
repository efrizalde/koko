// Page rows (`koko open-url`, `orchestrator/browser_open.rs`). Included into `orchestrator::tests`.

fn page_rows(fixture: &Fixture, thread: &Thread) -> Vec<(BrowserOpenRequest, Option<BrowserOpenResolution>)> {
    fixture.orchestrator.browser_rows(thread.id).unwrap()
}

#[tokio::test]
async fn a_page_waits_in_the_thread_and_nothing_opens_it_by_itself() {
    let fixture = Fixture::new();
    // Full access answers harness permissions by itself; it still never opens a page.
    let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
    let open = |url: &str| fixture.orchestrator.request_browser_open(thread.id, live.session_instance_id, url.to_string(), Some("xdg-open".into()));
    assert_eq!(open("https://dash.cloudflare.com/login").await, super::browser_open::BrowserOpenReply::Shown);
    for refused in ["file:///etc/passwd", "javascript:alert(1)", "ssh://host", "https://"] {
        assert!(matches!(open(refused).await, super::browser_open::BrowserOpenReply::Refused(_)), "{refused}");
    }
    let stale = fixture.orchestrator.request_browser_open(thread.id, Uuid::now_v7(), "https://a.test/".into(), None).await;
    assert!(matches!(stale, super::browser_open::BrowserOpenReply::Refused(_)), "a replaced session cannot raise rows");

    let rows = page_rows(&fixture, &thread);
    let [(request, None)] = rows.as_slice() else { panic!("one waiting row: {rows:?}") };
    assert_eq!((request.host.as_str(), request.opener.as_deref(), request.callback.as_ref()), ("dash.cloudflare.com", Some("xdg-open"), None));
    // The transcript shows it as a row that waits.
    let transcript = koko_store::project_transcript(&fixture.store.events_for_thread(thread.id).unwrap());
    assert!(transcript.iter().any(|entry| matches!(entry, TranscriptEntry::BrowserOpen { request: row, resolution: None, .. } if row.id == request.id)));

    // Open on one client; a second client pressing Open again is fine, Dismiss afterwards is not.
    fixture.orchestrator.resolve_browser_open(thread.id, request.id, BrowserOpenOutcome::Opened, Some("Mac".into())).unwrap();
    fixture.orchestrator.resolve_browser_open(thread.id, request.id, BrowserOpenOutcome::Opened, None).unwrap();
    assert!(fixture.orchestrator.resolve_browser_open(thread.id, request.id, BrowserOpenOutcome::Dismissed, None).is_err());
    let rows = page_rows(&fixture, &thread);
    let [(_, Some(resolution))] = rows.as_slice() else { panic!("{rows:?}") };
    assert_eq!((resolution.outcome, resolution.opened_on.as_deref()), (BrowserOpenOutcome::Opened, Some("Mac")));
    let resolved = fixture.store.events_for_thread(thread.id).unwrap().iter().filter(|event| matches!(event.payload, EventPayload::BrowserOpenResolved { .. })).count();
    assert_eq!(resolved, 1, "one resolution, from the user");
}

#[tokio::test]
async fn at_most_five_pages_wait_and_the_same_page_waits_once() {
    let fixture = Fixture::new();
    let (thread, live) = fixture.tool_thread(PermissionMode::Supervised).await;
    let open = |url: String| fixture.orchestrator.request_browser_open(thread.id, live.session_instance_id, url, None);
    use super::browser_open::{BrowserOpenReply, MAX_PENDING_PER_THREAD};
    for n in 0..MAX_PENDING_PER_THREAD {
        assert_eq!(open(format!("https://a.test/{n}")).await, BrowserOpenReply::Shown);
    }
    assert_eq!(open("https://a.test/0".into()).await, BrowserOpenReply::Duplicate);
    assert_eq!(open("https://a.test/next".into()).await, BrowserOpenReply::Limited);
    assert_eq!(page_rows(&fixture, &thread).len(), MAX_PENDING_PER_THREAD);
    // Answering one makes room, and a dismissed page may be asked for again.
    let first = page_rows(&fixture, &thread)[0].0.id;
    fixture.orchestrator.resolve_browser_open(thread.id, first, BrowserOpenOutcome::Dismissed, None).unwrap();
    assert_eq!(open("https://a.test/0".into()).await, BrowserOpenReply::Shown);
    assert_eq!(open("https://a.test/next".into()).await, BrowserOpenReply::Limited);
}

/// The agent's machine, as the computer with the browser's daemon sees it: peeks go to the real
/// orchestrator; a redirect is checked there and replayed to `harness`, a stand-in for the program
/// waiting on the page's port (which this test's own catch holds on the same host).
struct AgentMachine {
    orchestrator: Orchestrator,
    harness: u16,
    calls: std::sync::Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl super::remote_delegation::RemoteHub for AgentMachine {
    fn self_id(&self) -> String {
        "mac".into()
    }
    fn self_name(&self) -> String {
        "Mac".into()
    }
    fn resolve(&self, _query: &str) -> Result<super::remote_delegation::RemoteTarget, String> {
        Err("none".into())
    }
    fn target(&self, _id: &str) -> Option<super::remote_delegation::RemoteTarget> {
        None
    }
    fn targets(&self) -> Vec<super::remote_delegation::RemoteTarget> {
        Vec::new()
    }
    async fn call(&self, _target: &str, method: &str, params: serde_json::Value) -> Result<serde_json::Value, super::remote_delegation::CallFailure> {
        use koko_protocol::methods::*;
        self.calls.lock().unwrap().push(method.to_string());
        let remote = |error: anyhow::Error| super::remote_delegation::CallFailure::Remote(RpcError::invalid_params(error.to_string()));
        match method {
            PeerBrowserPeek::NAME => {
                let p: PeerBrowserPeekParams = serde_json::from_value(params).unwrap();
                Ok(serde_json::to_value(self.orchestrator.browser_peek(p.thread_id, p.request_id).map_err(remote)?).unwrap())
            }
            PeerBrowserCallback::NAME => {
                let p: PeerBrowserCallbackParams = serde_json::from_value(params).unwrap();
                let peek = self.orchestrator.browser_peek(p.thread_id, p.request_id).map_err(remote)?;
                crate::login_handoff::check_redirect(&peek.handoff, &peek.state, &p.path_and_query).map_err(remote)?;
                Ok(serde_json::to_value(crate::login_handoff::replay(self.harness, &p.path_and_query).await.map_err(remote)?).unwrap())
            }
            _ => Err(super::remote_delegation::CallFailure::Remote(RpcError::method_not_found(method))),
        }
    }
    fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
        tokio::sync::broadcast::channel(1).1
    }
    fn kick(&self) {}
    async fn kicked(&self) {}
    fn shutdown(&self) -> tokio_util::sync::CancellationToken {
        tokio_util::sync::CancellationToken::new()
    }
}

/// Whether this daemon listens on `port` for a handoff (its registry, not the socket: a parallel test may
/// own the port number once this process let it go).
fn port_free(port: u16) -> bool {
    !crate::login_handoff::listening(port)
}

async fn wait_port_free(port: u16) {
    for _ in 0..200 {
        if port_free(port) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("port {port} is still held");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_that_comes_back_to_localhost_is_caught_only_once_someone_opens_it() {
    let fixture = Fixture::new();
    let (thread, live) = fixture.tool_thread(PermissionMode::Supervised).await;
    let port = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap().local_addr().unwrap().port();
    let page = |state: &str| format!("https://dash.cloudflare.com/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A{port}%2Foauth%2Fcallback&state={state}");
    let open = |url: String| fixture.orchestrator.request_browser_open(thread.id, live.session_instance_id, url, None);
    assert_eq!(open(page("s1")).await, super::browser_open::BrowserOpenReply::Shown);
    let request = page_rows(&fixture, &thread)[0].0.clone();
    assert_eq!(request.callback, Some(koko_protocol::methods::LoginHandoff { port, path: "/oauth/callback".into() }));
    // Raising the row binds nothing.
    assert!(port_free(port), "no listener for a row nobody opened");

    // A stand-in for `wrangler login` waiting for its redirect.
    let harness = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let harness_port = harness.local_addr().unwrap().port();
    let (got, mut got_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        while let Ok((mut socket, _)) = harness.accept().await {
            let mut buffer = vec![0u8; 4096];
            let n = socket.read(&mut buffer).await.unwrap_or(0);
            let _ = got.send(String::from_utf8_lossy(&buffer[..n]).lines().next().unwrap_or_default().to_string());
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
        }
    });
    let hub = Arc::new(AgentMachine { orchestrator: fixture.orchestrator.clone(), harness: harness_port, calls: Default::default() });
    // Open, on the computer with the browser: its daemon catches the redirect first, then the client opens the page.
    let params = koko_protocol::methods::AccountLoginHandoffParams {
        machine_id: "fedora".into(),
        login_id: crate::login_handoff::browser_handoff_id(thread.id, request.id),
    };
    let caught = crate::login_handoff::start_with(hub.clone(), crate::login_handoff::Source::Browser, params, Duration::from_secs(30), Duration::from_millis(50))
        .await
        .unwrap();
    assert_eq!(caught.url, request.url);
    assert!(!port_free(port), "Open holds the port");
    fixture.orchestrator.resolve_browser_open(thread.id, request.id, BrowserOpenOutcome::Opened, Some("Mac".into())).unwrap();
    let browser = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy().build().unwrap();
    let back = browser.get(format!("http://127.0.0.1:{port}/oauth/callback?code=c&state=s1")).send().await.unwrap();
    assert_eq!(back.status(), 200);
    assert_eq!(got_rx.recv().await.unwrap(), "GET /oauth/callback?code=c&state=s1 HTTP/1.1");
    wait_port_free(port).await; // one redirect is all it takes

    // Dismiss lets go of a catch that was started: the agent's machine stops answering the peek.
    assert_eq!(open(page("s2")).await, super::browser_open::BrowserOpenReply::Shown);
    let second = page_rows(&fixture, &thread).into_iter().find(|(row, _)| row.url.ends_with("s2")).unwrap().0;
    let params = koko_protocol::methods::AccountLoginHandoffParams {
        machine_id: "fedora".into(),
        login_id: crate::login_handoff::browser_handoff_id(thread.id, second.id),
    };
    crate::login_handoff::start_with(hub.clone(), crate::login_handoff::Source::Browser, params, Duration::from_secs(30), Duration::from_millis(50))
        .await
        .unwrap();
    assert!(!port_free(port));
    fixture.orchestrator.resolve_browser_open(thread.id, second.id, BrowserOpenOutcome::Dismissed, None).unwrap();
    wait_port_free(port).await;
}
