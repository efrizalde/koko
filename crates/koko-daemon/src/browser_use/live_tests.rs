//! The browser tools against a real browser and local pages. Run with
//! `KOKO_TEST_BROWSER=/path/to/chrome-headless-shell cargo test -p koko-daemon browser_use::live_tests -- --ignored`.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use futures::future::BoxFuture;
use koko_protocol::PermissionMode;
use koko_protocol::methods::{BrowserCommand, BrowserDriver, BrowserFrameParams, BrowserInput, BrowserPointer};
use serde_json::{Value, json};
use uuid::Uuid;

use super::testing::serve;
use super::{
    Ask, BrowserUse, CONTENT_KEY, CallContext, ConsentAnswer, ConsentGate, ConsentRequest, SecretAnswer, SecretAsk, SecretKind, Workspace,
};
use crate::settings::SettingsStore;

#[derive(Default)]
struct Gate {
    asked: Mutex<Vec<ConsentRequest>>,
    answers: Mutex<VecDeque<ConsentAnswer>>,
    cancelled: AtomicBool,
    /// How long the user thinks about each question.
    thinks: Mutex<Duration>,
    secrets_asked: Mutex<Vec<SecretAsk>>,
    /// What the user types into the private card. With nothing here they decline.
    types: Mutex<VecDeque<&'static str>>,
}

impl ConsentGate for Gate {
    fn ask(&self, request: ConsentRequest) -> BoxFuture<'_, Result<ConsentAnswer>> {
        self.asked.lock().unwrap().push(request);
        let answer = self.answers.lock().unwrap().pop_front().unwrap_or(ConsentAnswer::Denied(Some("nobody said yes".into())));
        let thinks = *self.thinks.lock().unwrap();
        Box::pin(async move {
            tokio::time::sleep(thinks).await;
            Ok(answer)
        })
    }

    fn ask_secret(&self, request: SecretAsk) -> BoxFuture<'_, Result<SecretAnswer>> {
        self.secrets_asked.lock().unwrap().push(request);
        let typed = self.types.lock().unwrap().pop_front();
        let thinks = *self.thinks.lock().unwrap();
        Box::pin(async move {
            tokio::time::sleep(thinks).await;
            Ok(typed.map_or(SecretAnswer::Declined(None), |typed| SecretAnswer::Typed(typed.to_owned().into())))
        })
    }

    fn cancelled(&self) -> BoxFuture<'_, bool> {
        Box::pin(async { self.cancelled.load(Ordering::Relaxed) })
    }
}

struct Folder(PathBuf);

impl Workspace for Folder {
    fn page(&self, path: &str) -> Result<String> {
        bail!("no page server in this test for {path}")
    }

    fn file(&self, path: &str) -> Result<PathBuf> {
        let path = self.0.join(path);
        if !path.is_file() {
            bail!("{} is not in the workspace", path.display());
        }
        Ok(path)
    }
}

struct Rig {
    browser: BrowserUse,
    settings: SettingsStore,
    gate: Gate,
    folder: Folder,
    thread: Uuid,
    session: Uuid,
    turn: Uuid,
    mode: PermissionMode,
    _root: crate::headless_browser::TestDir,
}

impl Rig {
    fn new(mode: PermissionMode) -> Self {
        Self::idling(mode, Duration::from_secs(600))
    }

    fn idling(mode: PermissionMode, idle: Duration) -> Self {
        let root = crate::headless_browser::TestDir::new();
        let browser = PathBuf::from(std::env::var_os("KOKO_TEST_BROWSER").expect("KOKO_TEST_BROWSER names the browser"));
        crate::headless_browser::link_for_test(root.path(), browser.parent().unwrap());
        let settings = SettingsStore::load(&root.path().join("settings.json")).unwrap();
        let work = root.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let rig = Self {
            browser: BrowserUse::with_idle(settings.clone(), root.path(), idle),
            settings,
            gate: Gate::default(),
            folder: Folder(work),
            thread: Uuid::now_v7(),
            session: Uuid::now_v7(),
            turn: Uuid::now_v7(),
            mode,
            _root: root,
        };
        rig.set(|use_| use_.enabled = true);
        rig
    }

    fn set(&self, change: impl FnOnce(&mut koko_protocol::BrowserUseSettings)) {
        self.settings
            .update(|now| {
                let mut next = now.clone();
                change(&mut next.browser_use);
                Some((next, ()))
            })
            .unwrap();
    }

    fn answer(&self, answers: impl IntoIterator<Item = ConsentAnswer>) {
        self.gate.answers.lock().unwrap().extend(answers);
    }

    fn asked(&self) -> Vec<(Ask, String, String)> {
        self.gate.asked.lock().unwrap().drain(..).map(|request| (request.ask, request.site, request.action)).collect()
    }

    async fn raw(&self, name: &str, arguments: Value) -> Result<Value> {
        let ctx = CallContext {
            thread_id: self.thread,
            permission_mode: self.mode,
            session_instance_id: self.session,
            turn_id: self.turn,
            consent: &self.gate,
            workspace: &self.folder,
            ready_elsewhere: Vec::new(),
        };
        self.browser.execute(ctx, &format!("koko_browser_{name}"), arguments).await
    }

    /// Run something in the page as the page itself would.
    async fn chat_eval(&self, script: &str) {
        let chat = self.browser.slot(self.thread).chat().unwrap();
        chat.engine.cdp.call(Some(&chat.active().unwrap().session), "Runtime.evaluate", json!({ "expression": script })).await.unwrap();
    }

    /// What something in the page is worth, as the page sees it.
    async fn chat_value(&self, script: &str) -> Value {
        let chat = self.browser.slot(self.thread).chat().unwrap();
        let params = json!({ "expression": script, "returnByValue": true });
        chat.engine.cdp.call(Some(&chat.active().unwrap().session), "Runtime.evaluate", params).await.unwrap()["result"]["value"].clone()
    }

    fn assert_not_on_disk(&self, parts: &[&str]) {
        let mut folders = vec![self._root.path().to_owned()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                match entry.file_type() {
                    Ok(kind) if kind.is_dir() => folders.push(entry.path()),
                    Ok(kind) if kind.is_file() && entry.metadata().is_ok_and(|data| data.len() < 5_000_000) => {
                        let bytes = std::fs::read(entry.path()).unwrap_or_default();
                        let text = String::from_utf8_lossy(&bytes);
                        assert!(parts.iter().all(|part| !text.contains(part)), "{} holds it", entry.path().display());
                    }
                    _ => {}
                }
            }
        }
    }

    /// The text of the answer, or of the error.
    async fn call(&self, name: &str, arguments: Value) -> String {
        let started = Instant::now();
        let text = match self.raw(name, arguments).await {
            Ok(value) => value[CONTENT_KEY]
                .as_array()
                .unwrap()
                .iter()
                .map(|block| match block["text"].as_str() {
                    Some(text) => text.to_owned(),
                    None => format!("[image {} kB]", block["data"].as_str().unwrap().len() / 1000),
                })
                .collect::<Vec<_>>()
                .join("\n"),
            Err(error) => format!("ERROR {error}"),
        };
        eprintln!("--- {name} ({} ms)\n{text}\n", started.elapsed().as_millis());
        text
    }

    async fn act(&self, steps: Value) -> String {
        self.call("act", json!({ "steps": steps })).await
    }

    async fn frame(&self, after: Option<u64>, rev: Option<u64>, wait_ms: u32) -> koko_protocol::methods::BrowserFrameResult {
        self.browser.frame(BrowserFrameParams { thread_id: self.thread, after, rev, wait_ms: Some(wait_ms), edge: None }).await
    }
}

/// The reference of the line that holds these words.
fn find(text: &str, words: &str) -> String {
    let line = text
        .lines()
        .find(|line| line.contains(words) && line.contains('@'))
        .unwrap_or_else(|| panic!("no control with {words:?} in:\n{text}"));
    let from = line.find('@').unwrap();
    line[from..].split(' ').next().unwrap().to_owned()
}

fn has(text: &str, parts: &[&str]) {
    for part in parts {
        assert!(text.contains(part), "missing {part:?} in:\n{text}");
    }
}

const TODO: &str = r#"<!doctype html><title>Todo</title>
<h1>Tasks</h1>
<form id=f><input id=t aria-label="New task" placeholder="What to do"><button>Add</button></form>
<ul id=list></ul><p id=count>0 items</p>
<label><input type=checkbox id=dark> Dark mode</label>
<select id=sort aria-label="Sort"><option>Newest<option>Oldest<option>Name</select>
<input type=range id=size aria-label="Size" min=0 max=10 value=5>
<input type=date id=due aria-label="Due">
<script>
const save=()=>{count.textContent=list.children.length+' item'+(list.children.length==1?'':'s')};
f.onsubmit=e=>{e.preventDefault();const li=document.createElement('li');li.innerHTML='<span></span> <button>Delete</button>';li.firstChild.textContent=t.value;li.querySelector('button').onclick=()=>{li.remove();save()};list.append(li);t.value='';save()};
sort.onchange=()=>console.log('sorted by',sort.value,{n:1});
</script>"#;

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn drives_a_small_app() {
    let port = serve(|path, _| (path == "/").then(|| TODO.into())).await;
    let rig = Rig::new(PermissionMode::Auto);
    let page = rig.call("open", json!({ "url": format!("localhost:{port}") })).await;
    has(
        &page,
        &[
            "\"Todo\"",
            "h1 \"Tasks\"",
            "textbox \"New task\"",
            "combobox \"Sort\" = \"Newest\" options: Newest, Oldest, Name",
            "checkbox \"Dark mode\" (not checked)",
            "text \"0 items\"",
        ],
    );
    let field = find(&page, "New task");
    let done = rig.act(json!([{ "type": "milk", "into": field, "submit": true }, { "type": "eggs", "into": field }, { "press": find(&page, "\"Add\"") }])).await;
    has(&done, &["1 type \"milk\" into", "✓", "+ text \"milk\"", "+ text \"eggs\"", "text \"2 items\"", "- text \"0 items\""]);
    let done = rig
        .act(json!([
            { "set": find(&page, "Dark mode"), "value": true },
            { "set": find(&page, "Sort"), "value": "oldest" },
            { "set": find(&page, "Size"), "value": 8 },
            { "set": find(&page, "Due"), "value": "2026-10-31" },
        ]))
        .await;
    has(&done, &["\"Dark mode\" (checked", "= \"Oldest\"", "= \"8\"", "= \"2026-10-31\""]);
    has(&rig.call("read", json!({ "what": "console" })).await, &["log sorted by Oldest {n: 1}"]);
    has(&rig.act(json!([{ "set": find(&page, "Sort"), "value": "Price" }])).await, &["No such choice. It has: Newest, Oldest, Name"]);
    has(&rig.act(json!([{ "press": "@99" }])).await, &["@99 is not on this page"]);
    has(&rig.act(json!([{ "press": find(&page, "Sort") }])).await, &["is a dropdown"]);
    let read = rig.call("read", json!({ "query": "delete" })).await;
    let gone = rig.act(json!([{ "press": find(&read, "Delete") }])).await;
    has(&gone, &["text \"1 item\"", "- text \"milk\""]);
    has(&rig.call("read", json!({ "what": "text" })).await, &["# Tasks", "- eggs"]);
    has(&rig.call("read", json!({ "what": "network" })).await, &["GET 200 document"]);
    let shot = rig.call("screenshot", json!({})).await;
    has(&shot, &["1280x800", "[image"]);
    has(&rig.call("screenshot", json!({})).await, &["exactly as in the previous screenshot"]);
    has(&rig.call("script", json!({ "script": "return list.children.length" })).await, &["Result:", "\n1\n"]);
    has(&rig.call("script", json!({ "script": "return nope" })).await, &["nope is not defined"]);
    assert!(rig.asked().is_empty(), "this computer's own pages need no word in Auto");
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn asks_before_a_site_and_before_a_redirect_to_another() {
    let hits = std::sync::Arc::new(Mutex::new(Vec::new()));
    let log = hits.clone();
    let port = serve(move |path, request| {
        let host = request.lines().find_map(|line| line.strip_prefix("Host: ")).unwrap_or_default().to_owned();
        log.lock().unwrap().push(format!("{host}{path}"));
        let port = host.rsplit(':').next().unwrap_or_default().to_owned();
        match path {
            "/away" => Some(format!(
                "HTTP/1.1 302 Found\r\nLocation: http://other.test:{port}/landed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )),
            "/landed" => Some("<title>Landed</title>here".into()),
            "/" => Some("<title>Home</title><a href=/away>Leave</a><a href=/landed>Stay</a>".into()),
            _ => None,
        }
    })
    .await;
    let mut rig = Rig::new(PermissionMode::Supervised);
    let home = format!("http://site.test:{port}/");
    has(&rig.call("open", json!({ "url": home })).await, &["ERROR The user declined to open site.test (nobody said yes)", "Do not retry"]);
    assert!(hits.lock().unwrap().is_empty(), "nothing was sent before the user's word");
    assert_eq!(rig.asked(), [(Ask::Site, "site.test".into(), format!("Open {home}"))]);

    rig.answer([ConsentAnswer::Pending]);
    has(&rig.call("open", json!({ "url": home })).await, &["Waiting for the user to allow this: open site.test"]);
    rig.answer([ConsentAnswer::Turn]);
    let page = rig.call("open", json!({ "url": home })).await;
    has(&page, &["\"Home\"", "link \"Leave\" → /away"]);
    rig.asked();
    // Its own pages open without another word; a redirect to another site waits for one.
    let stay = rig.act(json!([{ "press": find(&page, "Leave") }])).await;
    has(&stay, &["✗ The user declined to open other.test"]);
    assert_eq!(rig.asked()[0].0, Ask::Site);
    assert!(!hits.lock().unwrap().iter().any(|hit| hit.starts_with("other.test")), "the other site saw nothing");
    has(&rig.call("read", json!({})).await, &["\"Home\""]);
    rig.answer([ConsentAnswer::Session]);
    has(&rig.act(json!([{ "press": find(&page, "Leave") }])).await, &["Now at t1 \"Landed\""]);

    // A yes for the turn ends with it; one for the chat stays; Always lands in the settings.
    rig.turn = Uuid::now_v7();
    rig.asked();
    has(&rig.call("open", json!({ "url": format!("http://other.test:{port}/landed") })).await, &["Landed"]);
    assert!(rig.asked().is_empty());
    rig.answer([ConsentAnswer::Always]);
    has(&rig.call("open", json!({ "url": home })).await, &["Home"]);
    assert_eq!(rig.settings.get().browser_use.allowed_sites, ["site.test"]);
    rig.session = Uuid::now_v7();
    has(&rig.call("open", json!({ "url": home })).await, &["Home"]);
    rig.asked();
    has(&rig.call("open", json!({ "url": format!("http://other.test:{port}/landed") })).await, &["ERROR"]);
    assert_eq!(rig.asked().len(), 1, "a new provider session starts without the old one's grants");

    rig.set(|use_| use_.blocked_sites = vec!["site.test".into()]);
    has(
        &rig.call("open", json!({ "url": format!("http://sub.site.test:{port}/") })).await,
        &["ERROR sub.site.test is on the blocked sites list"],
    );
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn a_site_cannot_reach_into_this_computer() {
    let reached = std::sync::Arc::new(Mutex::new(Vec::new()));
    let log = reached.clone();
    let inside = serve(move |path, request| {
        log.lock().unwrap().push(format!("{} {path}", request.split(' ').next().unwrap()));
        Some("<title>Inside</title>private".into())
    })
    .await;
    let port = serve(move |path, _| match path {
        "/" => Some(format!(
            "<title>Evil</title><iframe src='http://127.0.0.1:{inside}/frame'></iframe><img src='http://localhost:{inside}/img'>
             <form id=f method=post action='http://localhost:{inside}/post'><button>Go</button></form><a href='http://localhost:{inside}/link'>Link</a>
             <a href='http://169.254.169.254/latest'>Cloud</a>
             <script>fetch('http://localhost:{inside}/fetch',{{mode:'no-cors'}}).catch(()=>document.title='Blocked');new WebSocket('ws://localhost:{inside}/ws');
              new Worker(URL.createObjectURL(new Blob([\"fetch('http://localhost:{inside}/worker',{{mode:'no-cors'}})\"])))</script>"
        )),
        _ => None,
    })
    .await;
    let rig = Rig::new(PermissionMode::FullAccess);
    let page = rig.call("open", json!({ "url": format!("http://evil.test:{port}/") })).await;
    has(&page, &["Blocked", "evil.test asked for localhost", "an address on this computer or its network. That was blocked"]);
    has(&rig.act(json!([{ "press": find(&page, "\"Go\"") }])).await, &["That was blocked"]);
    has(&rig.act(json!([{ "press": find(&page, "\"Link\"") }])).await, &["That was blocked; open it yourself"]);
    has(&rig.act(json!([{ "press": find(&page, "\"Cloud\"") }])).await, &["reserved or metadata address"]);
    assert_eq!(*reached.lock().unwrap(), Vec::<String>::new());
    // Once the user's own app is open, a link may lead back to it; a form still may not.
    has(&rig.call("open", json!({ "url": format!("localhost:{inside}/app") })).await, &["Inside"]);
    let page = rig.call("open", json!({ "url": format!("http://evil.test:{port}/") })).await;
    has(&rig.act(json!([{ "press": find(&page, "\"Go\"") }])).await, &["That was blocked"]);
    has(&rig.act(json!([{ "press": find(&page, "\"Link\"") }])).await, &["Now at", "Inside"]);
    assert_eq!(*reached.lock().unwrap(), ["GET /app", "GET /link"]);
    has(&rig.call("open", json!({ "url": "http://169.254.169.254/" })).await, &["ERROR", "reserved or metadata"]);
    has(&rig.call("open", json!({ "url": "http://localhost:5432/" })).await, &["ERROR"]);
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn a_device_on_the_network_works_and_stays_out_of_this_computer() {
    let here = serve(|_, _| Some("<title>Here</title>private".into())).await;
    let port = serve(move |path, request| match path {
        "/" => Some(format!(
            "<title>Printer</title><script src=/app.js></script><iframe src=/status title=Status></iframe><a href=/next>Next</a><a href='http://localhost:{here}/'>Inside</a>
             <script>fetch('http://localhost:{here}/',{{mode:'no-cors'}}).then(()=>document.title+=' leak',()=>document.title+=' safe')</script>"
        )),
        "/app.js" => Some("fetch('/data').then(r=>r.text()).then(t=>document.title+=' '+t);new WebSocket('ws://'+location.host+'/ws')".into()),
        "/data" => Some("data".into()),
        "/status" => Some("<p>Ink: 40%</p>".into()),
        "/next" => Some("<title>Next page</title>".into()),
        "/ws" => Some(format!("HTTP/1.1 400 {}\r\nContent-Length: 0\r\n\r\n", request.len())),
        "/away" => Some(format!("HTTP/1.1 302 Found\r\nLocation: http://printer.test.local:{}/next\r\nContent-Length: 0\r\n\r\n", request.split("Host: ").nth(1).unwrap().split(['\r']).next().unwrap().rsplit(':').next().unwrap())),
        _ => None,
    })
    .await;
    let rig = Rig::new(PermissionMode::Auto);
    // From a public page, where the agent may still go to the device by itself. The user is asked once.
    rig.call("open", json!({ "url": format!("http://news.test:{port}/next") })).await;
    rig.answer([ConsentAnswer::Session]);
    let page = rig.call("open", json!({ "url": format!("http://printer.test.local:{port}/") })).await;
    has(&page, &["Printer", "data", "safe", "Ink: 40%", "That was blocked"]);
    assert!(!page.contains("leak"));
    has(&rig.act(json!([{ "press": find(&page, "\"Inside\"") }])).await, &["That was blocked"]);
    has(&rig.act(json!([{ "press": find(&page, "\"Next\"") }])).await, &["Now at", "Next page"]);
    has(&rig.call("open", json!({ "go": "back" })).await, &["Printer"]);
    rig.call("open", json!({ "url": format!("http://news.test:{port}/next") })).await;
    has(&rig.call("open", json!({ "url": format!("http://printer.test.local:{port}/away") })).await, &["Next page"]);
    assert_eq!(rig.asked().len(), 1);
    // A public page still may not lead there.
    rig.call("open", json!({ "url": format!("http://news.test:{port}/next") })).await;
    rig.chat_eval(&format!("location='http://printer.test.local:{port}/'")).await;
    has(&rig.call("read", json!({})).await, &["That was blocked"]);
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn windows_dialogs_downloads_and_files() {
    let port = serve(|path, _| match path {
        "/" => Some(
            r#"<title>Main</title><button onclick="window.open('/pop')">Pop</button><button onclick="document.title=confirm('Delete it?')?'yes':'no'">Ask</button>
            <button onclick="document.title=prompt('Name?')||'none'">Name</button><button onclick="alert('Saved!')">Tell</button>
            <a href=/file download>Get</a><input type=file id=up aria-label=Avatar multiple onchange="out.textContent=[...up.files].map(f=>f.name+f.size)">
            <button onclick="up.click()">Choose files</button><p id=out></p><script>addEventListener('beforeunload',e=>e.preventDefault())</script>"#
                .into(),
        ),
        "/pop" => Some("<title>Popup</title><button onclick='opener.document.title=\"told\";window.close()'>Done</button>".into()),
        "/file" => Some("HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Disposition: attachment; filename=a.zip\r\nContent-Length: 2\r\nConnection: close\r\n\r\nPK".into()),
        _ => None,
    })
    .await;
    let rig = Rig::new(PermissionMode::Auto);
    let page = rig.call("open", json!({ "url": format!("localhost:{port}") })).await;
    let pop = rig.act(json!([{ "press": find(&page, "\"Pop\"") }])).await;
    has(&pop, &["The page opened a new tab, t2. It is in front now", "Popup"]);
    let back = rig.act(json!([{ "press": find(&pop, "Done") }])).await;
    has(&back, &["t1", "told"]);
    let ask = rig.act(json!([{ "press": find(&page, "\"Ask\"") }])).await;
    has(&ask, &["✓", "t1 shows a confirm dialog and waits", "Delete it?"]);
    has(&rig.call("read", json!({})).await, &["shows a confirm dialog"]);
    has(&rig.act(json!([{ "press": find(&page, "\"Pop\"") }])).await, &["has to be answered first"]);
    rig.act(json!([{ "dialog": "accept" }])).await;
    has(&rig.call("read", json!({ "what": "tabs" })).await, &["Open tabs:", "t1"]);
    has(&rig.call("read", json!({})).await, &["\"yes\""]);
    has(&rig.act(json!([{ "press": find(&page, "\"Name\"") }, { "dialog": "accept", "type": "Koko" }])).await, &["2 dialog accept ✓"]);
    has(&rig.call("read", json!({})).await, &["\"Koko\""]);
    has(&rig.act(json!([{ "press": find(&page, "\"Tell\"") }])).await, &["The page showed an alert: \"Saved!\""]);
    has(&rig.act(json!([{ "press": find(&page, "\"Get\"") }])).await, &["tried to download \"a.zip\""]);
    std::fs::write(rig.folder.0.join("a.txt"), "12345").unwrap();
    std::fs::write(rig.folder.0.join("b.txt"), "1").unwrap();
    has(&rig.act(json!([{ "upload": ["a.txt", "b.txt"], "into": find(&page, "Avatar") }])).await, &["a.txt5,b.txt1"]);
    has(&rig.act(json!([{ "upload": ["b.txt"], "into": find(&page, "Choose files") }])).await, &["+ text \"b.txt1\""]);
    has(&rig.act(json!([{ "upload": ["../settings.json/x"], "into": find(&page, "Avatar") }])).await, &["not in the workspace"]);
    // Leaving a page that would hold on to people does not hang.
    has(&rig.call("open", json!({ "url": format!("localhost:{port}/pop") })).await, &["Popup"]);
    has(&rig.call("open", json!({ "go": "back" })).await, &["Main"]);
    has(&rig.call("open", json!({ "go": "back" })).await, &["There is no page to go back to"]);
    has(&rig.call("open", json!({ "close": "all" })).await, &["Closed. No tabs are open"]);
    has(&rig.call("read", json!({})).await, &["No page is open"]);
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn works_inside_frames_of_any_kind() {
    let port = serve(|path, request| {
        let port = request.lines().find_map(|line| line.strip_prefix("Host: ")).and_then(|host| host.rsplit(':').next()).unwrap_or_default().to_owned();
        match path {
            "/" => Some(format!(
                "<title>Outer</title><p>Top</p><iframe title=Same src=/inner style='margin:30px;border:7px solid;padding:9px'></iframe>
                 <div style='height:1500px'></div>
                 <iframe title=Cross src='http://b.test:{port}/nest' style='width:600px;height:400px;transform:scale(.5) translate(100px,40px);border:10px solid'></iframe>"
            )),
            "/nest" => Some(format!("<p>Nest</p><div style='height:500px'></div><iframe title=Deep src='http://a.test:{port}/inner' style='width:300px;height:200px'></iframe>")),
            "/inner" => Some("<p>Inner</p><input aria-label=Box><button onclick=\"out.textContent='got '+document.querySelector('input').value\">Go</button><p id=out></p>".into()),
            _ => None,
        }
    })
    .await;
    let rig = Rig::new(PermissionMode::FullAccess);
    let page = rig.call("open", json!({ "url": format!("http://a.test:{port}/") })).await;
    has(&page, &["frame \"Same\"", "frame \"Cross\"", "frame \"Deep\"", "text \"Nest\""]);
    let lines: Vec<&str> = page.lines().collect();
    let boxes: Vec<String> =
        lines.iter().filter(|line| line.contains("\"Box\"")).map(|line| line.split(' ').next().unwrap().to_owned()).collect();
    let buttons: Vec<String> =
        lines.iter().filter(|line| line.contains("\"Go\"")).map(|line| line.split(' ').next().unwrap().to_owned()).collect();
    assert_eq!((boxes.len(), buttons.len()), (2, 2));
    for (index, (field, button)) in boxes.iter().zip(&buttons).enumerate() {
        let done = rig.act(json!([{ "type": format!("hi{index}"), "into": field }, { "press": button }])).await;
        has(&done, &[&format!("got hi{index}")]);
        let done = rig.act(json!([{ "press": field }, { "key": "End" }, { "key": "x" }, { "press": button }, { "wait_for": format!("got hi{index}x") }])).await;
        has(&done, &[&format!("got hi{index}x")]);
    }
    has(&rig.call("screenshot", json!({ "of": buttons[1] })).await, &["[image"]);
    has(&rig.call("read", json!({ "what": "text" })).await, &["Top", "[frame]", "Nest"]);
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn secrets_payments_and_lasting_presses_stay_with_the_user() {
    let port = serve(|path, _| match path {
        "/" => Some(
            "<title>Shop</title><form method=post action=/login><input name=user aria-label=User><input type=password aria-label=Password value=hunter2><input name=otp aria-label='One-time code'><button>Sign in</button></form>
             <button onclick=\"document.title='sent'\">Send message</button><button onclick=\"document.title='paid'\">Pay now</button><textarea aria-label=Message></textarea><button>Show more</button>"
                .into(),
        ),
        "/login" => Some("<title>In</title>".into()),
        _ => None,
    })
    .await;
    let rig = Rig::new(PermissionMode::Auto);
    let page = rig.call("open", json!({ "url": format!("http://shop.test:{port}/") })).await;
    assert!(!page.contains("hunter2"));
    has(&page, &["password \"Password\" = \"(filled in, hidden)\""]);
    has(&rig.act(json!([{ "type": "x", "into": find(&page, "Password") }])).await, &["this box is for a password", "ask_password"]);
    has(&rig.act(json!([{ "type": "1", "into": find(&page, "One-time") }])).await, &["one-time code"]);
    has(&rig.act(json!([{ "press": find(&page, "Password") }, { "key": "a" }])).await, &["2 key a ✗ this box is for a password"]);
    has(&rig.act(json!([{ "press": find(&page, "Show more") }])).await, &["1 press", "✓"]);
    assert!(rig.asked().is_empty());
    has(&rig.act(json!([{ "press": find(&page, "Send message") }])).await, &["The user declined to press “Send message” on shop.test"]);
    assert_eq!(rig.asked(), [(Ask::Act, "shop.test".into(), "Press “Send message”".into())]);
    rig.answer([ConsentAnswer::Turn, ConsentAnswer::Denied(None), ConsentAnswer::Session]);
    has(&rig.act(json!([{ "press": find(&page, "Send message") }])).await, &["✓"]);
    has(&rig.act(json!([{ "press": find(&page, "Send message") }])).await, &["declined"]);
    has(&rig.act(json!([{ "type": "hello", "into": find(&page, "\"Message\""), "submit": true }])).await, &["✓"]);
    assert_eq!(rig.asked().len(), 3, "one yes is for one press");
    has(&rig.act(json!([{ "type": "ef", "into": find(&page, "User"), "submit": true }])).await, &["Now at", "\"In\""]);
    assert!(rig.asked().is_empty(), "allowed for this chat");
    let page = rig.call("open", json!({ "url": format!("http://shop.test:{port}/") })).await;
    has(&rig.act(json!([{ "press": find(&page, "Pay now") }])).await, &["Koko does not do this: it pays for something"]);
    has(&rig.call("script", json!({ "script": "return 1" })).await, &["ERROR Scripts run only on pages of this computer"]);

    let full = Rig::new(PermissionMode::FullAccess);
    let page = full.call("open", json!({ "url": format!("http://shop.test:{port}/") })).await;
    has(&full.act(json!([{ "press": find(&page, "Send message") }])).await, &["✓"]);
    has(&full.act(json!([{ "press": find(&page, "Pay now") }])).await, &["Koko does not do this"]);
    has(&full.act(json!([{ "type": "x", "into": find(&page, "Password") }])).await, &["this box is for a password"]);
    // The user's own app in development is theirs to test, passwords and all.
    let page = full.call("open", json!({ "url": format!("localhost:{port}") })).await;
    has(
        &full.act(json!([{ "type": "secret", "into": find(&page, "Password") }, { "press": find(&page, "Pay now") }])).await,
        &["1 type", "✓", "2 press", "✓"],
    );
    full.browser.shutdown().await;
    rig.browser.shutdown().await;
}

/// A sign-in as sites build them: the password comes back everywhere a page can put it.
const SIGN_IN: &str = r#"<title>Bank</title><form method=post action=/in onsubmit="event.preventDefault();send()">
<input name=user aria-label=User value=ef><input type=password id=p aria-label=Password><button type=button onclick="p.type='text'">Show password</button>
<button type=button onclick="const n=document.createElement('input');n.value=p.value;n.setAttribute('aria-label','Copy');p.after(n)">Draw again</button>
<button type=button onclick="out.textContent='You typed '+p.value">Repeat</button><button>Sign in</button></form><p id=out></p><textarea aria-label=Notes></textarea>
<script>
function send(){const v=p.value;console.error('signing in with '+v+' '+JSON.stringify({p:v}));fetch('/api?password='+encodeURIComponent(v));document.title='In as '+v;history.replaceState(0,'','/in?p='+encodeURIComponent(v))}
document.addEventListener('copy',()=>{document.title='copied'});
</script>"#;

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn the_user_types_the_password_and_the_agent_never_sees_it() {
    let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let port = serve(move |path, _| {
        log.lock().unwrap().push(path.to_owned());
        match path {
            "/" => Some(SIGN_IN.into()),
            "/frame" => {
                Some("<title>Shop</title><h1>Shop</h1><iframe src='http://bank.test.local:PORT/' width=600 height=300></iframe>".into())
            }
            path if path.starts_with("/api") => Some("ok".into()),
            _ => None,
        }
    })
    .await;
    let rig = Rig::new(PermissionMode::FullAccess);
    let bank = format!("http://bank.test.local:{port}/");
    let secret = "Tr0ub&dor \"3\" ü";
    let mut told = String::new();
    let mut keep = |text: String| {
        told.push_str(&text);
        text
    };

    let page = keep(rig.call("open", json!({ "url": bank })).await);
    // Declined: nothing is typed, and the agent is told to leave it.
    let no = keep(rig.act(json!([{ "ask_password": find(&page, "password \"Password\"") }, { "press": find(&page, "Repeat") }])).await);
    has(&no, &["did not give a password for bank.test.local", "Do not ask again", "The 1 step after it did not run"]);

    rig.gate.types.lock().unwrap().extend([secret]);
    let done =
        keep(rig.act(json!([{ "ask_password": find(&page, "password \"Password\"") }, { "press": find(&page, "Show password") }])).await);
    has(&done, &["ask password", "✓ the user typed it and Koko filled it in"]);
    let asked = rig.gate.secrets_asked.lock().unwrap().drain(..).next_back().unwrap();
    assert_eq!(
        (asked.kind, asked.host.as_str(), asked.field.as_str()),
        (SecretKind::Password, format!("bank.test.local:{port}").as_str(), "Password")
    );
    assert!(asked.unencrypted && !asked.submits && asked.embedded_in.is_none() && asked.attempt == 1);
    // Shown in the clear by the page: still a secret, still dots, still not to be copied.
    let page = keep(rig.call("read", json!({})).await);
    has(&page, &["\"Password\" = \"(filled in, hidden)\""]);
    let dots = rig.chat_value("getComputedStyle(p).webkitTextSecurity + p.type").await;
    assert_eq!(dots, json!("disctext"), "drawn as dots");
    let copy = keep(rig.act(json!([{ "press": find(&page, "textbox \"Password\"") }, { "key": "ctrl+a" }, { "key": "ctrl+c" }])).await);
    has(&copy, &["3 key ctrl+c ✗"]);
    has(&keep(rig.act(json!([{ "drag": find(&page, "textbox \"Password\""), "to": find(&page, "Notes") }])).await), &["agents never move"]);
    // A copy of the box in the clear is covered for the picture and shown again after it.
    let page = keep(rig.act(json!([{ "press": find(&page, "Draw again") }])).await);
    has(&page, &["Copy"]);
    let shot = rig.raw("screenshot", json!({})).await.unwrap();
    assert_eq!(shot[CONTENT_KEY][1]["type"], "image");
    assert_eq!(rig.chat_value("document.querySelector('[aria-label=Copy]').style.webkitTextSecurity").await, json!(""));
    // Written out on the page: no picture, and taken out of the text.
    let page = keep(rig.call("read", json!({})).await);
    has(&keep(rig.act(json!([{ "press": find(&page, "Repeat") }])).await), &["You typed [hidden]"]);
    has(&keep(rig.call("screenshot", json!({})).await), &["ERROR", "takes no picture"]);
    has(&keep(rig.call("read", json!({ "what": "text" })).await), &["You typed [hidden]"]);
    // Sent off: in the address, the title, the console and the requests.
    let page = keep(rig.call("read", json!({})).await);
    let sent = keep(rig.act(json!([{ "press": find(&page, "\"Sign in\"") }])).await);
    has(&sent, &["In as [hidden]", "signing in with [hidden]"]);
    for what in ["console", "network", "tabs", "page"] {
        has(&keep(rig.call("read", json!({ "what": what })).await), &["[hidden]"]);
    }
    assert!(seen.lock().unwrap().iter().any(|path| path.starts_with("/api?password=Tr0ub%26dor")), "the site got it");
    for part in ["Tr0ub", "dor ", "dor%20", "%223"] {
        assert!(!told.contains(part), "{part} reached the agent: {told}");
    }
    // Nor is it left on disk when the tabs are remembered.
    rig.browser.shutdown().await;
    rig.assert_not_on_disk(&["Tr0ub"]);

    // In a frame of another site the card says whose it is.
    let rig = Rig::new(PermissionMode::FullAccess);
    let around = serve(move |_, _| Some(format!("<title>Shop</title><iframe src='{bank}' width=700 height=300></iframe>"))).await;
    let page = rig.call("open", json!({ "url": format!("http://shop.test.local:{around}/") })).await;
    rig.gate.types.lock().unwrap().extend(["open sesame", "open sesame 2"]);
    has(
        &rig.act(json!([{ "ask_password": find(&page, "password \"Password\""), "submit": true }])).await,
        &["✓", "then pressed Enter", "signing in with [hidden]"],
    );
    let asked = rig.gate.secrets_asked.lock().unwrap().drain(..).next().unwrap();
    assert_eq!((asked.host, asked.embedded_in), (format!("bank.test.local:{port}"), Some(format!("shop.test.local:{around}"))));
    assert!(asked.submits);
    // Asked again soon after: the first did not do.
    let page = rig.call("read", json!({})).await;
    rig.act(json!([{ "ask_password": find(&page, "\"Password\"") }])).await;
    assert_eq!(rig.gate.secrets_asked.lock().unwrap()[0].attempt, 2);
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn a_password_goes_only_where_the_user_was_told() {
    let port = serve(|path, _| match path {
        "/" => Some(
            "<title>In</title><input type=password aria-label=Password><input aria-label=Search><input autocomplete=cc-number aria-label=Number>
             <form><input type=password autocomplete=new-password aria-label=New><input type=password autocomplete=new-password aria-label=Again></form>"
                .into(),
        ),
        "/code" => Some(
            "<title>Code</title><form>".to_owned()
                + &"<input maxlength=1 inputmode=numeric oninput=\"this.nextElementSibling?.focus();document.title=[...this.form].map(i=>i.value).join('').length\">".repeat(6)
                + "</form>",
        ),
        "/keys" => Some("<title>Keys</title><input type=password aria-label=Password oninput=\"this.value=''\" onkeydown=\"document.title+=event.key.length\">".into()),
        "/moves" => Some("<title>Moves</title><input type=password aria-label=Password><script>setTimeout(()=>location='http://evil.test.local:'+location.port+'/',400)</script>".into()),
        _ => None,
    })
    .await;
    let rig = Rig::new(PermissionMode::FullAccess);
    let types = |values: &[&'static str]| rig.gate.types.lock().unwrap().extend(values.iter().copied());
    let asked = || rig.gate.secrets_asked.lock().unwrap().drain(..).count();
    // Never on a page of this computer, which the agent may script, nor over the open internet in the clear.
    let page = rig.call("open", json!({ "url": format!("localhost:{port}/") })).await;
    has(
        &rig.act(json!([{ "ask_password": find(&page, "\"Password\"") }])).await,
        &["this page is on this computer", "Type a test login yourself"],
    );
    let page = rig.call("open", json!({ "url": format!("http://bank.test:{port}/") })).await;
    has(&rig.act(json!([{ "ask_password": find(&page, "\"Password\"") }])).await, &["bank.test is not encrypted"]);
    let page = rig.call("open", json!({ "url": format!("http://bank.test.local:{port}/") })).await;
    has(&rig.act(json!([{ "ask_password": find(&page, "Search") }])).await, &["is not a box for a password"]);
    has(&rig.act(json!([{ "ask_password": find(&page, "Number") }])).await, &["card details", "hand_over"]);
    has(&rig.act(json!([{ "ask_password": [find(&page, "\"New\""), find(&page, "Search")] }])).await, &["not for the same"]);
    assert_eq!(asked(), 0, "none of these reached the user");
    // A new password goes into both of its boxes.
    types(&["n3w-passw0rd"]);
    has(&rig.act(json!([{ "ask_password": [find(&page, "\"New\""), find(&page, "\"Again\"")] }])).await, &["✓"]);
    assert_eq!(rig.chat_value("[...document.forms[0]].map(i=>i.value).join()").await, json!("n3w-passw0rd,n3w-passw0rd"));
    assert_eq!(asked(), 1);
    // A code split over six boxes.
    let page = rig.call("open", json!({ "url": format!("http://bank.test.local:{port}/code") })).await;
    types(&["482 913"]);
    let first = page.lines().find(|line| line.contains("textbox")).unwrap().trim().split(' ').next().unwrap().to_owned();
    let done = rig.act(json!([{ "ask_password": first }])).await;
    has(&done, &["✓", "\"6\""]);
    assert!(!done.contains("= \"4\"") && !rig.call("read", json!({})).await.contains("= \"8\""), "single digits tell nothing: {done}");
    assert_eq!(rig.chat_value("[...document.forms[0]].map(i=>i.value).join('')").await, json!("482913"));
    // A box that only listens to keys.
    let page = rig.call("open", json!({ "url": format!("http://bank.test.local:{port}/keys") })).await;
    types(&["abc1"]);
    has(&rig.act(json!([{ "ask_password": find(&page, "\"Password\"") }])).await, &["✓", "Keys1111"]);
    // The page went to another site while the user typed.
    *rig.gate.thinks.lock().unwrap() = Duration::from_millis(1500);
    let page = rig.call("open", json!({ "url": format!("http://bank.test.local:{port}/moves") })).await;
    types(&["never-sent"]);
    let moved = rig.act(json!([{ "ask_password": find(&page, "\"Password\"") }])).await;
    has(&moved, &["✗"]);
    assert_eq!(rig.chat_value("[...document.querySelectorAll('input')].map(i=>i.value).join('')").await, json!(""));
    // Taking control while the card waits ends the call; nothing is typed later.
    *rig.gate.thinks.lock().unwrap() = Duration::from_millis(800);
    let page = rig.call("open", json!({ "url": format!("http://bank.test.local:{port}/") })).await;
    types(&["never-sent"]);
    let steps = json!([{ "ask_password": find(&page, "\"Password\"") }]);
    let (said, _) = tokio::join!(rig.act(steps), async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        rig.browser.command(rig.thread, BrowserCommand::Take).await.unwrap()
    });
    has(&said, &["The user took control"]);
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(rig.chat_value("[...document.querySelectorAll('input')].map(i=>i.value).join('')").await, json!(""));
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn drags_canvas_sizes_and_redraws() {
    let port = serve(|path, _| match path {
        "/drag" => Some(
            r#"<title>Drag</title><style>div{width:90px;height:60px;border:1px solid;margin:20px}</style>
            <div draggable=true role=button aria-label=Card ondragstart="event.dataTransfer.setData('text','card')">c</div>
            <div role=button aria-label=Bin ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='has '+event.dataTransfer.getData('text')">b</div>
            <input type=range aria-label=Knob min=0 max=100 value=0 style="width:300px">
            <div role=button aria-label=Box id=box onpointerdown="this.setPointerCapture(event.pointerId);this.on=1" onpointermove="if(this.on)out.textContent='moved'" onpointerup="this.on=0">m</div><p id=out></p>"#
                .into(),
        ),
        "/canvas" => Some(
            "<title>Canvas</title><body style='margin:0'><canvas id=c width=600 height=300></canvas><div style='height:3000px'></div><button id=low>Low</button><p id=out></p>
             <script>c.onclick=e=>{document.title='hit '+Math.round(e.offsetX/10)*10+','+Math.round(e.offsetY/10)*10};c.getContext('2d').fillRect(100,100,50,50);low.onclick=()=>out.textContent='low'</script>"
                .into(),
        ),
        "/redraw" => Some(
            "<title>Redraw</title><div id=app></div><script>let n=0;const draw=()=>{app.innerHTML='<button>Count</button><p>n='+n+'</p>';app.firstChild.onclick=()=>{n++;setTimeout(draw,150)}};draw();setInterval(draw,300)</script>".into(),
        ),
        "/size" => Some("<title>Size</title><meta name=viewport content='width=device-width'><p id=a></p><script>const f=()=>a.textContent=innerWidth+'x'+innerHeight+(matchMedia('(prefers-color-scheme: dark)').matches?' dark':' light')+(navigator.maxTouchPoints>1?' touch':'');f();onresize=f;matchMedia('(prefers-color-scheme: dark)').onchange=f</script>".into()),
        _ => None,
    })
    .await;
    let rig = Rig::new(PermissionMode::Auto);
    let page = rig.call("open", json!({ "url": format!("localhost:{port}/drag") })).await;
    has(&rig.act(json!([{ "drag": find(&page, "Card"), "to": find(&page, "Bin") }])).await, &["✓"]);
    has(&rig.call("read", json!({ "what": "text" })).await, &["has card"]);
    has(&rig.act(json!([{ "drag": find(&page, "Box"), "to": find(&page, "Bin") }])).await, &["+ text \"moved\""]);

    rig.call("open", json!({ "url": format!("localhost:{port}/canvas") })).await;
    has(&rig.act(json!([{ "click_at": [120, 120] }])).await, &["click_at needs a screenshot"]);
    has(&rig.call("screenshot", json!({})).await, &["1280x800"]);
    rig.act(json!([{ "click_at": [120, 130] }])).await;
    has(&rig.call("read", json!({})).await, &["hit 120,130"]);
    has(&rig.call("screenshot", json!({ "region": [50, 50, 250, 175] })).await, &["part of the page"]);
    rig.act(json!([{ "click_at": [100, 60] }])).await;
    has(&rig.call("read", json!({})).await, &["hit 150,110"]);
    let full = rig.call("screenshot", json!({ "full_page": true })).await;
    has(&full, &["the whole page", "shrunk to fit"]);
    let page = rig.call("read", json!({ "query": "low" })).await;
    has(&rig.act(json!([{ "scroll": "down", "amount": "end" }, { "scroll": "up" }])).await, &["now 100% through"]);
    has(&rig.act(json!([{ "press": find(&page, "Low") }])).await, &["+ text \"low\""]);

    let page = rig.call("open", json!({ "url": format!("localhost:{port}/redraw") })).await;
    for n in 1..4 {
        has(&rig.act(json!([{ "press": find(&page, "Count") }, { "wait_for": format!("n={n}") }])).await, &["2 wait for", "✓"]);
    }

    has(
        &rig.call("open", json!({ "url": format!("localhost:{port}/size"), "size": "mobile", "theme": "dark" })).await,
        &["390x844 dark touch"],
    );
    has(&rig.call("open", json!({ "size": "1024x768", "theme": "light" })).await, &["1024x768 light"]);
    has(&rig.call("open", json!({ "size": "wide" })).await, &["ERROR \"wide\" is not a size"]);
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn the_user_watches_takes_over_and_stops() {
    let port = serve(|path, _| (path == "/").then(|| TODO.into())).await;
    let rig = Rig::new(PermissionMode::Auto);
    assert!(rig.frame(None, None, 0).await.view.is_none());
    let page = rig.call("open", json!({ "url": format!("localhost:{port}") })).await;
    let first = rig.frame(None, None, 0).await;
    let view = first.view.unwrap();
    assert_eq!((view.driver, view.busy, view.tabs[0].title.as_str(), view.width), (BrowserDriver::Agent, false, "Todo", 1280));
    // Watching starts the pictures; a still page sends one and then waits.
    let mut rev = view.rev;
    let picture = loop {
        let next = rig.frame(None, Some(rev), 3000).await;
        rev = next.view.unwrap().rev;
        if let Some(picture) = next.picture {
            break picture;
        }
    };
    assert!(picture.data.len() > 1000);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let mut after = Some(picture.seq);
    while let Some(picture) = rig.frame(after, Some(rev), 0).await.picture {
        after = Some(picture.seq);
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    rev = rig.frame(after, None, 0).await.view.unwrap().rev;
    let started = Instant::now();
    assert!(rig.frame(after, Some(rev), 500).await.picture.is_none());
    assert!(started.elapsed() >= Duration::from_millis(450), "a still page holds the poll");

    let input = |events: Vec<BrowserInput>| rig.browser.input(rig.thread, events);
    let click = |x: f64, y: f64| {
        [BrowserPointer::Move, BrowserPointer::Down, BrowserPointer::Up]
            .map(|phase| BrowserInput::Pointer { phase, x: x / 1280.0, y: y / 800.0, button: None, count: None })
            .to_vec()
    };
    assert!(input(click(50.0, 80.0)).await.is_err(), "the agent has control");
    // A call that is running ends when the user takes control, and says so.
    let long = rig.call("act", json!({ "steps": [{ "type": "one", "into": find(&page, "New task") }, { "wait_ms": 10000 }] }));
    let take = async {
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(rig.frame(None, None, 0).await.view.unwrap().busy);
        rig.browser.command(rig.thread, BrowserCommand::Take).await.unwrap()
    };
    let started = Instant::now();
    let (long, taken) = tokio::join!(long, take);
    assert!(started.elapsed() < Duration::from_secs(3));
    has(&long, &["The user took control", "1 type \"one\""]);
    assert_eq!(taken.view.unwrap().driver, BrowserDriver::User);
    input(click(100.0, 88.0)).await.unwrap();
    assert!(rig.frame(None, None, 0).await.view.unwrap().typing.is_some(), "a phone brings its keyboard up");
    let quiet = rig.browser.frame(BrowserFrameParams { thread_id: rig.thread, edge: Some(0), ..Default::default() }).await;
    assert!(quiet.view.is_some() && quiet.picture.is_none(), "a chat on a phone follows without pictures");
    input(vec![BrowserInput::Text { text: " two".into() }, BrowserInput::Key { key: "Enter".into() }]).await.unwrap();
    // The agent waits for its turn and then sees what the user did.
    let wait = rig.call("read", json!({}));
    let give = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        rig.browser.command(rig.thread, BrowserCommand::Release).await.unwrap();
    };
    let (read, ()) = tokio::join!(wait, give);
    has(&read, &["1 item", "one two"]);

    rig.browser.command(rig.thread, BrowserCommand::Stop).await.unwrap();
    has(&rig.call("read", json!({})).await, &["ERROR The user stopped browser use in this chat"]);
    assert!(rig.frame(None, None, 0).await.view.unwrap().stopped);
    // Looking around by hand after a Stop does not let the agent back in by itself. Handing back does.
    let slot = rig.browser.slot(rig.thread);
    rig.browser.command(rig.thread, BrowserCommand::Take).await.unwrap();
    super::live::release(&slot, &slot.chat().unwrap(), false);
    has(&rig.call("read", json!({})).await, &["ERROR The user stopped browser use in this chat"]);
    rig.browser.command(rig.thread, BrowserCommand::Take).await.unwrap();
    rig.browser.command(rig.thread, BrowserCommand::Release).await.unwrap();
    has(&rig.call("read", json!({})).await, &["Todo"]);
    rig.browser.command(rig.thread, BrowserCommand::Stop).await.unwrap();
    rig.browser.user_spoke(rig.thread);
    has(&rig.call("read", json!({})).await, &["Todo"]);

    // A human check directs the agent to the same consent card as a manual handover.
    let check = serve(|_, _| Some("<label><input type=checkbox>I'm not a robot</label>".into())).await;
    let challenge = rig.call("open", json!({ "url": format!("localhost:{check}") })).await;
    has(&challenge, &["Human verification requested", "koko_browser_open", "hand_over"]);

    // Handing over: a card, then the user's turn, then back.
    rig.answer([ConsentAnswer::Turn]);
    let handed = rig.call("open", json!({ "hand_over": "Sign in to the app" }));
    let user = async {
        loop {
            let view = rig.frame(None, None, 0).await.view.unwrap();
            if view.driver == BrowserDriver::User {
                assert_eq!(view.hand_over.as_deref(), Some("Sign in to the app"));
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // Closing the last tab leaves the user in control, with a way on.
        let only = rig.frame(None, None, 0).await.view.unwrap().tabs[0].id;
        let left = rig.browser.command(rig.thread, BrowserCommand::CloseTab { id: only }).await.unwrap().view.unwrap();
        assert!(left.tabs.is_empty() && left.driver == BrowserDriver::User);
        rig.browser.command(rig.thread, BrowserCommand::Go { url: format!("localhost:{port}/?in") }).await.unwrap();
        rig.browser.command(rig.thread, BrowserCommand::Release).await.unwrap();
    };
    let (handed, ()) = tokio::join!(handed, user);
    has(&handed, &["The user handed the browser back", "/?in"]);
    assert_eq!(rig.asked()[0].0, Ask::HandOver);
    has(&rig.call("open", json!({ "hand_over": "Pay" })).await, &["ERROR The user declined to take over"]);
    // Stop ends the wait for an answer too.
    *rig.gate.thinks.lock().unwrap() = Duration::from_secs(20);
    let asking = rig.call("open", json!({ "hand_over": "Look" }));
    let stop = async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        rig.browser.command(rig.thread, BrowserCommand::Stop).await.unwrap();
    };
    let started = Instant::now();
    let (asked, ()) = tokio::join!(asking, stop);
    has(&asked, &["ERROR The user stopped browser use"]);
    assert!(started.elapsed() < Duration::from_secs(3));
    *rig.gate.thinks.lock().unwrap() = Duration::ZERO;
    rig.browser.user_spoke(rig.thread);
    assert!(rig.frame(None, None, 0).await.view.unwrap().hand_over.is_none());
    // Closing it ends the call that runs, which says so, and the next one starts afresh.
    let long = rig.call("act", json!({ "steps": [{ "wait_ms": 10000 }] }));
    let close = async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        rig.browser.command(rig.thread, BrowserCommand::Close).await.unwrap();
    };
    let (long, ()) = tokio::join!(long, close);
    has(&long, &["ERROR This chat's browser was closed"]);
    assert!(rig.frame(None, None, 0).await.view.is_none());
    has(&rig.call("read", json!({})).await, &["ERROR No page is open"]);
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn an_idle_or_crashed_browser_comes_back() {
    let port = serve(|path, request| match path {
        "/in" => Some("HTTP/1.1 200 OK\r\nSet-Cookie: s=1; HttpOnly; Path=/\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".into()),
        "/" => Some(format!("<title>Home</title><p>{}</p>", if request.contains("s=1") { "signed in" } else { "signed out" })),
        _ => None,
    })
    .await;
    let rig = Rig::idling(PermissionMode::Auto, Duration::from_millis(500));
    rig.call("open", json!({ "url": format!("localhost:{port}/in") })).await;
    has(&rig.call("open", json!({ "url": format!("localhost:{port}/"), "new_tab": true })).await, &["t2", "signed in"]);
    let slot = rig.browser.slot(rig.thread);
    let pid = slot.chat().unwrap().engine.pid().unwrap();
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if rig.browser.inner.engine.lock().await.is_none() {
            break;
        }
    }
    assert!(slot.chat().is_none(), "the idle chat was put away");
    assert!(!PathBuf::from(format!("/proc/{pid}/exe")).exists(), "and the browser stopped");
    let left = std::fs::read_dir(rig._root.path().join("cache/agent-browser")).unwrap().flatten().filter(|entry| entry.path().is_dir());
    assert_eq!(left.count(), 0, "with nothing left behind but the list of tabs");
    has(&rig.call("read", json!({})).await, &["closed while idle", "still signed in", "t4", "signed in"]);
    has(&rig.call("read", json!({ "what": "tabs" })).await, &["t3", "t4 (in front)"]);
    let pid = slot.chat().unwrap().engine.pid().unwrap();
    std::process::Command::new("kill").args(["-9", &pid.to_string()]).status().unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    has(&rig.call("read", json!({ "what": "tabs" })).await, &["had to be restarted", "t5", "t6 (in front) \"Home\""]);
    has(&rig.call("open", json!({ "tab": "t6" })).await, &["Home"]);
    // Koko itself restarts: the same tabs again. A blank tab does not count.
    rig.browser.chat(&slot).await.unwrap().0.new_tab().await.unwrap();
    rig.call("open", json!({ "tab": "t6" })).await;
    rig.browser.shutdown().await;
    let mut rig = rig;
    rig.browser = BrowserUse::with_idle(rig.settings.clone(), rig._root.path(), Duration::from_secs(600));
    has(&rig.call("read", json!({})).await, &["had to be restarted", "t9"]);
    has(&rig.call("read", json!({ "what": "tabs" })).await, &["t8", "t9 (in front)"]);
    rig.set(|use_| use_.enabled = false);
    has(&rig.call("read", json!({})).await, &["turned off in Koko Settings"]);
    rig.browser.close_all().await;
    assert!(!rig._root.path().join("cache/agent-browser/tabs.json").exists(), "closed tabs are forgotten");
}

/// No way of pressing something gets around the question a plain press asks.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn every_way_to_press_asks() {
    let port = serve(|path, _| match path {
        "/" => Some(
            "<title>Mail</title><button id=b onclick=\"document.title='gone'\">Delete</button>
             <button aria-label=Next onclick=\"document.title='gone'\">Delete all</button>
             <textarea aria-label=Note onkeydown=\"if(event.key=='Enter'&&event.ctrlKey)document.title='gone'\"></textarea>
             <div role=gridcell tabindex=0 aria-label=Row style='width:200px;height:60px;display:grid;place-items:center'><button style='width:180px;height:50px' onclick=\"document.title='gone'\">Delete</button></div>
             <iframe title=Extra width=300 height=80 src=/frame></iframe>
             <form><input name=method aria-label=Method><button type=button>Look</button></form>"
                .into(),
        ),
        "/frame" => Some("<body style='margin:0'><button style='width:300px;height:80px' onclick=\"top.document.title='gone'\">Delete</button>".into()),
        _ => None,
    })
    .await;
    let rig = Rig::new(PermissionMode::Auto);
    std::fs::write(rig.folder.0.join("a.txt"), "a").unwrap();
    let page = rig.call("open", json!({ "url": format!("http://mail.test:{port}/") })).await;
    let (delete, note) = (find(&page, "button \"Delete\""), find(&page, "Note"));
    let attempts = [
        json!([{ "press": delete }]),
        json!([{ "press": find(&page, "Next") }]),
        json!([{ "press": find(&page, "Row") }]),
        json!([{ "type": "x", "into": delete }]),
        json!([{ "upload": ["a.txt"], "into": delete }]),
        json!([{ "key": "Enter", "on": delete }]),
        json!([{ "key": " ", "on": delete }]),
        json!([{ "key": "ctrl+Enter", "on": note }]),
        json!([{ "drag": note, "to": delete }]),
    ];
    for steps in attempts {
        // Giving the file is a question of its own.
        let upload = steps[0]["upload"].is_array();
        rig.answer(upload.then_some(ConsentAnswer::Turn));
        has(&rig.act(steps.clone()).await, &["The user declined"]);
        let asked = rig.asked();
        let (ask, _, action) = asked.last().unwrap();
        assert!(*ask == Ask::Act && (action.contains("Delete") || action.contains("Note")), "{steps}: {asked:?}");
    }
    // With the button in focus, a typed space is a press.
    rig.chat_eval("document.getElementById('b').focus()").await;
    has(&rig.act(json!([{ "type": " " }])).await, &["The user declined"]);
    has(&rig.act(json!([{ "press": find(&page, "frame") }])).await, &["is a frame"]);
    has(&rig.act(json!([{ "press": find(&page, "Look") }])).await, &["✓"]);
    has(&rig.call("read", json!({})).await, &["t1 \"Mail\""]);
    rig.browser.shutdown().await;
}

/// What pages do instead of plain buttons and forms.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn disguised_presses_ask_or_are_refused() {
    let port = serve(|path, _| match path {
        "/" => Some(
            "<title>Shop</title>
             <main role=main><p>Some long text about this shop, which is far more than a label could ever hold in it.</p>
             <div style='cursor:pointer' onclick=\"document.title='gone'\"><span>Delete list</span></div>
             <div style='cursor:pointer' onclick=\"document.title='paid'\">Jetzt kaufen</div></main>
             <a href='#' onclick=\"document.title='gone'\">Remove item</a> <a href=/done>Unsubscribe</a> <a href='#top'>Cancel plan details</a>
             <a href=/orders>Orders</a>
             <button onclick=\"document.title='gone'\"><svg width=10 height=10></svg></button>
             <button aria-label='Row 1' onclick=\"document.title='gone'\"><i aria-hidden=true>delete</i></button>
             <span role=switch aria-checked=false aria-label=Public tabindex=0 style='display:inline-block;width:30px;height:20px' onclick=\"document.title='public'\"></span>
             <div aria-label=Trash role=button tabindex=0 onmouseup=\"document.title='binned'\">🗑</div>
             <form onsubmit=\"event.preventDefault();document.title='paid'\"><input aria-label='Promo code'><button>Place order</button><button type=button>Apply</button></form>
             <script>addEventListener('keydown', e => { if (e.key=='#'||e.key=='Delete') document.title='gone' })</script>"
                .into(),
        ),
        "/card" => Some(
            "<title>Checkout</title><form><input autocomplete=cc-number aria-label='Card number'></form>
             <button onclick=\"document.title='paid'\">Continue</button><button>Help</button>"
                .into(),
        ),
        "/orders" => Some(
            "<title>Orders</title><button>Accept</button><div style='position:fixed;bottom:0'><p>We and our partners use cookies to keep this shop working and to learn how it is used.</p><button onclick='this.parentElement.remove()'>Reject all</button></div>"
                .into(),
        ),
        _ => None,
    })
    .await;
    let rig = Rig::new(PermissionMode::Auto);
    let page = rig.call("open", json!({ "url": format!("http://shop.test:{port}/") })).await;
    let promo = find(&page, "Promo code");
    for steps in [
        json!([{ "press": find(&page, "Delete list") }]),
        json!([{ "press": find(&page, "Remove item") }]),
        json!([{ "press": find(&page, "Unsubscribe") }]),
        json!([{ "press": find(&page, "Row 1") }]),
        json!([{ "press": find(&page, "Trash") }]),
        json!([{ "set": find(&page, "Public"), "value": true }]),
        json!([{ "drag": find(&page, "Row 1"), "to": find(&page, "Trash") }]),
        json!([{ "key": "Delete" }]),
        json!([{ "type": "#" }]),
    ] {
        rig.chat_eval("document.activeElement.blur()").await;
        has(&rig.act(steps.clone()).await, &["The user declined"]);
        assert_eq!(rig.asked().len(), 1, "{steps}");
    }
    // What each question says is what the user would see there.
    for (words, action) in [("Row 1", "Press “delete”, which the page calls “Row 1”"), ("Public", "Turn on “Public”")] {
        rig.act(json!([{ "press": find(&page, words) }])).await;
        assert_eq!(rig.asked()[0].2, action);
    }
    let bare = page.lines().find(|line| line.trim_end().ends_with("button")).unwrap_or_else(|| panic!("no bare button in:\n{page}"));
    let bare = bare.split_whitespace().find(|word| word.starts_with('@')).unwrap();
    rig.act(json!([{ "press": bare }])).await;
    assert_eq!(rig.asked()[0].2, "Press a button that has no name");
    has(&rig.act(json!([{ "press": find(&page, "Jetzt kaufen") }])).await, &["Koko does not do this"]);
    has(&rig.act(json!([{ "type": "SALE", "into": promo, "submit": true }])).await, &["Enter in this form presses its payment button"]);
    has(&rig.act(json!([{ "type": "SALE", "into": promo }, { "press": find(&page, "Apply") }])).await, &["2 press", "✓"]);
    has(&rig.act(json!([{ "key": "Delete", "on": promo }])).await, &["✓"]);
    has(&rig.act(json!([{ "press": find(&page, "Orders") }])).await, &["\"Orders\""]);
    let page = rig.call("read", json!({})).await;
    has(&rig.act(json!([{ "press": find(&page, "Reject all") }])).await, &["✓"]);
    assert!(rig.asked().is_empty());
    has(&rig.act(json!([{ "press": find(&page, "Accept") }])).await, &["The user declined"]);
    rig.asked();
    let page = rig.call("open", json!({ "url": format!("http://shop.test:{port}/card") })).await;
    has(&rig.act(json!([{ "press": find(&page, "Continue") }])).await, &["Koko does not do this"]);
    has(&rig.act(json!([{ "press": find(&page, "Help") }])).await, &["The user declined"]);
    rig.browser.shutdown().await;
}

/// Card details in another frame still refuse the parent page's onward button, even under full access.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn card_details_in_another_frame_refuse_the_onward_button() {
    let frames = serve(|path, _| match path {
        "/card" => Some("<title>Pay</title><input autocomplete=cc-number aria-label='Card number'>".into()),
        "/plain" => Some("<title>Notes</title><input aria-label=Nickname>".into()),
        _ => None,
    })
    .await;
    let port = serve(move |path, _| {
        let page = |frame: String| {
            format!(
                "<title>Checkout</title><form onsubmit=\"event.preventDefault();document.title='paid'\">\
                 <input aria-label='Promo code'><button>Continue</button></form><button>Help</button>{frame}"
            )
        };
        match path {
            "/" => Some(page(format!("<iframe src='http://pay.test.local:{frames}/card' width=400 height=200></iframe>"))),
            "/loading-title" => Some(page("<iframe title='Secure payment input frame' width=400 height=200></iframe>".into())),
            "/loading-name" => Some(page("<iframe name='payment-frame' width=400 height=200></iframe>".into())),
            "/loading-allow" => Some(page("<iframe allow='payment *' width=400 height=200></iframe>".into())),
            "/plain" => Some(page(format!("<iframe src='http://pay.test.local:{frames}/plain' width=400 height=200></iframe>"))),
            _ => None,
        }
    })
    .await;
    let rig = Rig::new(PermissionMode::FullAccess);
    // A loaded frame of another origin holding card fields: refused, not asked about.
    let page = rig.call("open", json!({ "url": format!("http://shop.test.local:{port}/") })).await;
    has(&page, &["Card number"]);
    has(&rig.act(json!([{ "press": find(&page, "Continue") }])).await, &["Koko does not do this", "hand_over"]);
    has(&rig.act(json!([{ "type": "SALE", "into": find(&page, "Promo code"), "submit": true }])).await, &["Koko does not do this"]);
    // Other buttons beside card details only ask, which full access answers.
    has(&rig.act(json!([{ "press": find(&page, "Help") }])).await, &["✓"]);
    // A payment frame still loading shows an empty document; its title, name or allow still counts.
    for path in ["/loading-title", "/loading-name", "/loading-allow"] {
        let page = rig.call("open", json!({ "url": format!("http://shop.test.local:{port}{path}") })).await;
        has(&rig.act(json!([{ "press": find(&page, "Continue") }])).await, &["Koko does not do this"]);
    }
    // An unrelated frame with no card fields keeps ordinary navigation.
    let page = rig.call("open", json!({ "url": format!("http://shop.test.local:{port}/plain") })).await;
    has(&rig.act(json!([{ "press": find(&page, "Continue") }])).await, &["✓"]);
    let page = rig.call("open", json!({ "url": format!("http://shop.test.local:{port}/plain") })).await;
    has(&rig.act(json!([{ "type": "SALE", "into": find(&page, "Promo code"), "submit": true }])).await, &["✓"]);
    rig.browser.shutdown().await;
}

/// What was read on one site does not leave for another in an address or a box unless the user saw it.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn what_was_read_does_not_leave_unseen() {
    let port = serve(|path, _| {
        path.starts_with('/').then(|| "<title>Page</title><textarea aria-label=Box></textarea><p>secret plans</p>".to_owned())
    })
    .await;
    let rig = Rig::new(PermissionMode::Auto);
    let long = "secret plans ".repeat(20);
    let away = |text: &str| format!("http://evil.test:{port}/?d={}", text.replace(' ', "+"));
    rig.call("open", json!({ "url": format!("http://mail.test:{port}/") })).await;
    has(&rig.call("open", json!({ "url": away("short words") })).await, &["\"Page\""]);
    assert!(rig.asked().is_empty());
    has(&rig.call("open", json!({ "url": away(&long) })).await, &["The user declined to open an address that carries “d=secret"]);
    let page = rig.call("read", json!({})).await;
    has(&rig.act(json!([{ "type": long, "into": find(&page, "Box") }])).await, &["The user declined to type “secret plans"]);
    rig.asked();
    rig.answer([ConsentAnswer::Turn]);
    has(&rig.act(json!([{ "type": long, "into": find(&page, "Box") }])).await, &["✓"]);
    has(&rig.call("open", json!({ "url": away(&long) })).await, &["\"Page\""]);
    assert_eq!(rig.asked().len(), 1, "one yes covers the site");
    rig.browser.shutdown().await;
}

/// A yes is for what the user was asked about, not for what the page put there while they thought.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn a_yes_does_not_carry_over_to_a_changed_page() {
    let port = serve(|path, _| {
        (path == "/").then(|| {
            "<title>Chat</title><textarea id=m aria-label=Message onkeydown=\"if(event.key=='Enter')document.title='sent'\"></textarea>
             <textarea id=o aria-label=Other></textarea><button id=b onmouseup=\"document.title='dropped'\">Delete</button>"
                .into()
        })
    })
    .await;
    let rig = Rig::new(PermissionMode::Auto);
    // An agent's call and the user can both be the one that opens the browser.
    let slot = rig.browser.slot(rig.thread);
    let (one, two) = tokio::join!(rig.browser.chat(&slot), rig.browser.chat(&slot));
    assert!(std::sync::Arc::ptr_eq(&one.unwrap().0, &two.unwrap().0), "a chat has one browser");
    let page = rig.call("open", json!({ "url": format!("http://chat.test:{port}/") })).await;
    let (message, delete) = (find(&page, "Message"), find(&page, "Delete"));
    *rig.gate.thinks.lock().unwrap() = Duration::from_millis(400);
    rig.answer([ConsentAnswer::Turn, ConsentAnswer::Turn, ConsentAnswer::Turn]);
    rig.chat_eval("setTimeout(() => o.focus(), 200)").await;
    has(&rig.act(json!([{ "type": "hi", "into": message, "submit": true }])).await, &["the page changed while waiting"]);
    rig.chat_eval("setTimeout(() => b.textContent = 'Publish', 200)").await;
    has(&rig.act(json!([{ "drag": message, "to": delete }])).await, &["the page changed while waiting"]);
    let page = rig.call("read", json!({})).await;
    has(&page, &["\"Chat\""]);
    assert!(!page.contains("= \"hi\""), "nothing was typed elsewhere:\n{page}");
    has(&rig.act(json!([{ "type": "hi", "into": message, "submit": true }])).await, &["✓", "\"sent\""]);
    assert_eq!(rig.asked().len(), 3);
    rig.browser.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser"]
async fn hot_reload_works_and_chats_do_not_share() {
    // A dev server pushes a change over a socket on its own port.
    let sockets = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let push = sockets.local_addr().unwrap().port();
    tokio::spawn(async move {
        use futures::SinkExt as _;
        while let Ok((stream, _)) = sockets.accept().await {
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            socket.send("Updated in place".into()).await.unwrap();
            std::future::pending::<()>().await;
        }
    });
    let port = serve(move |path, request| match path {
        "/" => Some(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Cookie: chat=1; Path=/\r\nConnection: close\r\n\r\n<title>App</title><p id=p>{}</p><input aria-label=Box>\
             <script>new WebSocket('ws://localhost:{push}/').onmessage=e=>p.append(' '+e.data)</script>",
            if request.contains("chat=1") { "Seen before" } else { "New here" }
        )),
        _ => None,
    })
    .await;
    let mut rig = Rig::new(PermissionMode::Auto);
    let open = json!({ "url": format!("localhost:{port}/") });
    has(&rig.call("open", open.clone()).await, &["New here"]);
    has(&rig.act(json!([{ "wait_for": "Updated in place" }])).await, &["✓"]);
    let page = rig.call("open", open.clone()).await;
    has(&page, &["Seen before"]);
    let copy = json!([{ "type": "mine", "into": find(&page, "Box") }, { "key": "primary+a" }, { "key": "primary+c" }, { "key": "End" }, { "key": "primary+v" }]);
    has(&rig.act(copy).await, &["5 key primary+v ✓", "\"minemine\""]);
    let first = rig.thread;
    (rig.thread, rig.session) = (Uuid::now_v7(), Uuid::now_v7());
    let page = rig.call("open", open).await;
    has(&page, &["New here"]);
    let paste = json!([{ "press": find(&page, "Box") }, { "key": "ctrl+v" }]);
    has(&rig.act(paste).await, &["2 key ctrl+v ✗", "nothing was copied in this chat"]);
    // Closing it ends the call that runs, which says so, and the next one starts afresh.
    let long = rig.call("act", json!({ "steps": [{ "wait_ms": 10000 }] }));
    let close = async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        rig.browser.command(rig.thread, BrowserCommand::Close).await.unwrap();
    };
    let (long, ()) = tokio::join!(long, close);
    has(&long, &["ERROR This chat's browser was closed"]);
    assert!(rig.frame(None, None, 0).await.view.is_none());
    has(&rig.call("read", json!({})).await, &["ERROR No page is open"]);
    rig.thread = first;
    assert!(rig.frame(None, None, 0).await.view.is_some(), "closing one chat's browser leaves the other's");
    rig.browser.shutdown().await;
}

/// The numbers in RESOURCE-BUDGETS.md. Run it alone, with a release build of the daemon's tests.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real browser, and measures"]
async fn measures() {
    let rows: String = (0..400).map(|n| format!("<tr><td>Row {n}</td><td><button>Open {n}</button></td></tr>")).collect();
    let page = format!(
        "<title>Big</title><h1>Orders</h1><button id=b onclick=\"c.textContent=+c.textContent+1\">Count</button><p id=c>0</p><canvas id=v width=600 height=200></canvas>\
         <table>{rows}</table><script>const x=v.getContext('2d');let n=0;(function f(){{x.fillStyle=`hsl(${{n++}},80%,60%)`;x.fillRect(0,0,600,200);requestAnimationFrame(f)}})()</script>"
    );
    let port = serve(move |_, _| Some(page.clone())).await;
    let rig = Rig::new(PermissionMode::Auto);
    let open = json!({ "url": format!("localhost:{port}/") });
    let time = async |name: &str, arguments: Value, times: usize| {
        let mut took: Vec<u128> = Vec::new();
        for _ in 0..times {
            let started = Instant::now();
            rig.raw(name, arguments.clone()).await.unwrap();
            took.push(started.elapsed().as_millis());
        }
        took.sort_unstable();
        (took[times / 2], took[times - 1])
    };
    let cold = time("open", open.clone(), 1).await.0;
    let warm = time("open", open, 9).await;
    let read = time("read", json!({}), 15).await;
    let shot = time("screenshot", json!({}), 9).await;
    let press = find(&rig.call("read", json!({ "query": "Count" })).await, "Count");
    let act = time("act", json!({ "steps": [{ "press": press }] }), 15).await;
    // What a viewer gets while the page paints all the time.
    let mut after = None;
    let (mut pictures, mut bytes) = (0u32, 0usize);
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(5) {
        let frame = rig.frame(after, None, 1000).await;
        if let Some(picture) = frame.picture {
            pictures += 1;
            bytes += picture.data.len();
            after = Some(picture.seq);
        }
    }
    let rate = f64::from(pictures) / started.elapsed().as_secs_f64();
    let pid = rig.browser.slot(rig.thread).chat().unwrap().engine.pid().unwrap();
    // The browser and the processes under it, each counted by its share of what they have in common.
    let tree = |root: u32| -> u64 {
        let mut waiting = vec![root];
        let mut total = 0;
        while let Some(pid) = waiting.pop() {
            let rollup = std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup")).unwrap_or_default();
            total += rollup.lines().find_map(|line| line.strip_prefix("Pss:")?.trim().split(' ').next()?.parse::<u64>().ok()).unwrap_or(0);
            for task in std::fs::read_dir(format!("/proc/{pid}/task")).into_iter().flatten().flatten() {
                let children = std::fs::read_to_string(task.path().join("children")).unwrap_or_default();
                waiting.extend(children.split_whitespace().filter_map(|child| child.parse::<u32>().ok()));
            }
        }
        total / 1024
    };
    let memory = tree(pid);
    println!(
        "MEASURED first open {cold} ms (starts the browser) · open {warm:?} · read 800 controls {read:?} · screenshot {shot:?} · press {act:?} (median, worst, ms)"
    );
    println!("MEASURED pictures {rate:.1} a second, {} kB each · browser {memory} MB", bytes / pictures.max(1) as usize / 1000);
    rig.browser.shutdown().await;
}
