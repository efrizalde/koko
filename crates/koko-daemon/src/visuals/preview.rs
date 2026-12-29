//! Pages rendered in Koko's own headless browser (`headless_browser.rs`).
use anyhow::{Context, Result, anyhow, bail, ensure};
use futures::{SinkExt, StreamExt};
use koko_protocol::process::NoWindow;
use koko_protocol::{
    VisualHeight,
    methods::{HtmlConsoleMessage, HtmlPreviewResult},
};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    process::Command,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message};

async fn executable(root: &Path) -> Result<PathBuf> {
    use crate::headless_browser::State;
    match crate::headless_browser::state(root) {
        State::Installed(path) => Ok(path),
        State::Unsupported => bail!("The HTML preview browser is unavailable on this platform. Publish still works."),
        State::Failed(error) => {
            crate::headless_browser::forget_failure(root);
            bail!("The preview browser could not install: {error}. Retry preview to install again. Publication still works.")
        }
        State::Missing | State::Installing { .. } => {
            crate::headless_browser::ensure(root);
            bail!("Koko is installing its preview browser (about 120 MB). Retry preview in a minute. Publication works without it.")
        }
    }
}

struct Scratch {
    path: PathBuf,
    server: Option<tokio::task::JoinHandle<()>>,
}
impl Drop for Scratch {
    fn drop(&mut self) {
        if let Some(server) = self.server.take() {
            server.abort();
        }
        let _ = std::fs::remove_dir_all(&self.path);
    }
}
fn browser_permits() -> &'static tokio::sync::Semaphore {
    static PERMITS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    &PERMITS
}
pub(super) async fn capture(root: &Path, html: String, width: u32, appearance: &str) -> Result<HtmlPreviewResult> {
    let executable = executable(root).await?;
    let _permit =
        browser_permits().try_acquire().map_err(|_| anyhow!("Two HTML previews are already rendering. Wait a moment and retry."))?;
    tokio::time::timeout(Duration::from_secs(45), render(root, executable, html, width, appearance))
        .await
        .context("The page took too long to preview. Check scripts or remote resources and retry.")?
}
/// Content height of a page at each width. Never installs the browser: publishing
/// must not depend on it, so an absent browser yields no heights.
pub(super) async fn measure(root: &Path, html: &str, widths: &[u32], fragment: &str) -> Result<Vec<VisualHeight>> {
    let crate::headless_browser::State::Installed(executable) = crate::headless_browser::state(root) else { return Ok(Vec::new()) };
    let _permit = browser_permits().acquire().await?;
    let mut session = Session::start(root, &executable, html.to_owned(), widths.len()).await?;
    let mut heights = Vec::with_capacity(widths.len());
    for &width in widths {
        let page_url = session.page_url.clone();
        let cdp = &mut session.cdp;
        cdp.call("Emulation.setDeviceMetricsOverride", json!({"width":width,"height":1,"deviceScaleFactor":1,"mobile":false})).await?;
        cdp.call(
            "Emulation.setEmulatedMedia",
            json!({"features":[{"name":"prefers-color-scheme","value":"dark"},{"name":"prefers-reduced-motion","value":"reduce"}]}),
        )
        .await?;
        cdp.loaded = false;
        // A distinct query forces a full document load; layout can depend on the width at load.
        cdp.call("Page.navigate", json!({"url":format!("{page_url}?w={width}{fragment}")})).await?;
        while !cdp.loaded {
            cdp.next().await?;
        }
        let measured =
            cdp.call("Runtime.evaluate", json!({"expression":SETTLE_AND_MEASURE,"awaitPromise":true,"returnByValue":true})).await?;
        let height =
            measured.pointer("/result/value").and_then(Value::as_u64).unwrap_or(80).clamp(80, u64::from(super::MAX_FIT_HEIGHT)) as u32;
        heights.push(VisualHeight { width, height });
    }
    session.shutdown().await;
    Ok(heights)
}
/// A transcript picture of a visual: transparent background, the content's own height up to `max` CSS pixels (a taller
/// page shows its top), and its controls. Device scale 2, or 1 for a page over `SHARP_HEIGHT`, so a tall picture stays
/// within GPU texture limits and a few tens of MB once decoded.
pub(super) struct Snapshot {
    pub height: u32,
    pub scale: u32,
    pub png: Vec<u8>,
    pub controls: Vec<koko_protocol::methods::VisualControl>,
}
pub(super) const SNAPSHOT_SCALE: u32 = 2;
/// Pictures up to this height (CSS pixels) are drawn at `SNAPSHOT_SCALE`; taller ones at 1.
const SHARP_HEIGHT: u32 = 3_000;
pub(super) async fn snapshot(root: &Path, html: String, width: u32, appearance: &str, fragment: &str, max: u32) -> Result<Snapshot> {
    let executable = executable(root).await?;
    let _permit = browser_permits().acquire().await?;
    tokio::time::timeout(Duration::from_secs(20), render_snapshot(root, executable, html, width, appearance, fragment, max))
        .await
        .context("The visual took too long to render. Reload to try again.")?
}
async fn render_snapshot(
    root: &Path,
    executable: PathBuf,
    html: String,
    width: u32,
    appearance: &str,
    fragment: &str,
    max: u32,
) -> Result<Snapshot> {
    let mut session = Session::start(root, &executable, html, 1).await?;
    let page_url = session.page_url.clone();
    let cdp = &mut session.cdp;
    let metrics = |height: u32, scale: u32| json!({"width":width,"height":height,"deviceScaleFactor":scale,"mobile":false});
    cdp.call("Emulation.setDeviceMetricsOverride", metrics(1, SNAPSHOT_SCALE)).await?;
    cdp.call("Emulation.setDefaultBackgroundColorOverride", json!({"color":{"r":0,"g":0,"b":0,"a":0}})).await?;
    cdp.call(
        "Emulation.setEmulatedMedia",
        json!({"features":[{"name":"prefers-color-scheme","value":appearance},{"name":"prefers-reduced-motion","value":"reduce"}]}),
    )
    .await?;
    cdp.call("Page.navigate", json!({"url":format!("{page_url}{fragment}")})).await?;
    while !cdp.loaded {
        cdp.next().await?;
    }
    let measured = cdp.call("Runtime.evaluate", json!({"expression":SETTLE_AND_MEASURE,"awaitPromise":true,"returnByValue":true})).await?;
    let height = measured.pointer("/result/value").and_then(Value::as_u64).unwrap_or(80).clamp(80, u64::from(max)) as u32;
    let scale = if height > SHARP_HEIGHT { 1 } else { SNAPSHOT_SCALE };
    cdp.call("Emulation.setDeviceMetricsOverride", metrics(height, scale)).await?;
    // A resize can reflow fluid charts: settle again before reading boxes and pixels.
    cdp.call("Runtime.evaluate", json!({"expression":SETTLE,"awaitPromise":true})).await?;
    let found = cdp.call("Runtime.evaluate", json!({"expression":CONTROLS,"returnByValue":true})).await?;
    let controls = found
        .pointer("/result/value")
        .and_then(|value| serde_json::from_value::<Vec<koko_protocol::methods::VisualControl>>(value.clone()).ok())
        .unwrap_or_default();
    let png = capture_png(cdp, width, height).await?;
    session.shutdown().await;
    Ok(Snapshot { height, scale, png, controls })
}
async fn capture_png(cdp: &mut Cdp, width: u32, height: u32) -> Result<Vec<u8>> {
    use base64::Engine as _;
    let params = json!({"format":"png","captureBeyondViewport":false,"clip":{"x":0,"y":0,"width":width,"height":height,"scale":1}});
    let result = cdp.call("Page.captureScreenshot", params).await?;
    let data = result["data"].as_str().ok_or_else(|| anyhow!("The preview browser returned no picture."))?;
    Ok(base64::engine::general_purpose::STANDARD.decode(data)?)
}
const SETTLE: &str = "document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))";
/// The page's interactive elements and their boxes: what a click on the picture may reach.
const CONTROLS: &str = r#"(()=>{const roles={button:'button',a:'link',summary:'button',select:'select',textarea:'field'};const out=[];for(const el of document.querySelectorAll('button,a[href],input,select,textarea,summary,label[for],[role=button],[role=tab],[role=switch],[role=checkbox],[role=radio],[role=slider],[role=link],[onclick],[data-koko-id]')){if(out.length>=200)break;const r=el.getBoundingClientRect();if(r.width<4||r.height<4)continue;const cs=getComputedStyle(el);if(cs.visibility==='hidden'||cs.display==='none'||cs.pointerEvents==='none'||Number(cs.opacity)===0)continue;const tag=el.tagName.toLowerCase();let role=el.getAttribute('role')||roles[tag]||'button';if(tag==='input'){const t=(el.type||'text').toLowerCase();role=t==='checkbox'?'checkbox':t==='radio'?'radio':t==='range'?'slider':['button','submit','reset'].includes(t)?'button':'field'}if(!['button','link','tab','switch','checkbox','radio','slider','field','select'].includes(role))role='button';const radius=parseFloat(cs.borderTopLeftRadius)||0;out.push({x:Math.round(r.left*2)/2,y:Math.round((r.top+scrollY)*2)/2,w:Math.round(r.width*2)/2,h:Math.round(r.height*2)/2,r:Math.min(radius,Math.min(r.width,r.height)/2),role})}return out})()"#;
const SETTLE_AND_MEASURE: &str = "document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height,document.body.scrollHeight,document.body.getBoundingClientRect().height)))))))";

/// One headless browser, its debugging connection and a page server.
struct Session {
    child: tokio::process::Child,
    cdp: Cdp,
    page_url: String,
    _scratch: Scratch,
}
impl Session {
    /// Serves `html` to up to `requests` loads, then starts the browser on a blank page.
    async fn start(root: &Path, executable: &Path, html: String, requests: usize) -> Result<Session> {
        let profile = root.join("cache/html-preview").join(format!("render-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&profile).await?;
        let mut scratch = Scratch { path: profile.clone(), server: None };
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let path = format!("/{}.html", uuid::Uuid::new_v4());
        let page_url = format!("http://{addr}{path}");
        scratch.server = Some(tokio::spawn(async move {
            for _ in 0..requests {
                let Ok((mut stream, _)) = listener.accept().await else { return };
                let mut request = [0u8; 4096];
                let Ok(n) = stream.read(&mut request).await else { return };
                let head = String::from_utf8_lossy(&request[..n]);
                if !head.starts_with(&format!("GET {path} ")) && !head.starts_with(&format!("GET {path}?")) {
                    return;
                }
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Security-Policy: {}\r\nReferrer-Policy: no-referrer\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    super::POLICY,
                    html.len()
                );
                if stream.write_all(headers.as_bytes()).await.is_ok() {
                    let _ = stream.write_all(html.as_bytes()).await;
                }
            }
        }));
        let mut child = Command::new(executable)
            .no_window()
            .args([
                "--headless=new",
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-gpu",
                "--hide-scrollbars",
                "--mute-audio",
                "--block-new-web-contents",
                "--disable-background-networking",
                "--disable-extensions",
                "--disable-sync",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("about:blank")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("The preview browser could not start. On Linux, install Chrome's system libraries and sandbox support.")?;
        tracing::debug!(pid = child.id(), "preview browser started");
        let port = loop {
            if let Ok(contents) = tokio::fs::read_to_string(profile.join("DevToolsActivePort")).await
                && let Some(port) = contents.lines().next().and_then(|n| n.parse::<u16>().ok())
            {
                break port;
            }
            ensure!(
                child.try_wait()?.is_none(),
                "The preview browser exited. On Linux, install Chrome's system libraries and sandbox support."
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        let client = reqwest::Client::builder().timeout(Duration::from_secs(5)).build()?;
        let targets: Value = client.get(format!("http://127.0.0.1:{port}/json/list")).send().await?.json().await?;
        let url = targets
            .as_array()
            .and_then(|targets| targets.iter().find(|target| target["type"] == "page"))
            .and_then(|target| target["webSocketDebuggerUrl"].as_str())
            .ok_or_else(|| anyhow!("The preview browser has no page target."))?;
        let (socket, _) = tokio_tungstenite::connect_async(url).await?;
        let mut cdp = Cdp { socket, id: 0, logs: Vec::new(), page_url: page_url.clone(), loaded: false };
        cdp.call("Page.enable", json!({})).await?;
        cdp.call("Runtime.enable", json!({})).await?;
        cdp.call("Log.enable", json!({})).await?;
        Ok(Session { child, cdp, page_url, _scratch: scratch })
    }
    async fn shutdown(mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}
async fn render(root: &Path, executable: PathBuf, html: String, width: u32, appearance: &str) -> Result<HtmlPreviewResult> {
    let mut session = Session::start(root, &executable, html, 1).await?;
    let page_url = session.page_url.clone();
    let cdp = &mut session.cdp;
    cdp.call("Emulation.setDeviceMetricsOverride", json!({"width":width,"height":1,"deviceScaleFactor":1,"mobile":false})).await?;
    cdp.call(
        "Emulation.setEmulatedMedia",
        json!({"features":[{"name":"prefers-color-scheme","value":appearance},{"name":"prefers-reduced-motion","value":"reduce"}]}),
    )
    .await?;
    cdp.call("Page.navigate", json!({"url":page_url})).await?;
    while !cdp.loaded {
        cdp.next().await?;
    }
    let measured = cdp.call("Runtime.evaluate", json!({"expression":SETTLE_AND_MEASURE,"awaitPromise":true,"returnByValue":true})).await?;
    let content_height = measured.pointer("/result/value").and_then(Value::as_u64).unwrap_or(80).clamp(1, 100_000) as u32;
    let captured_height = content_height.clamp(80, 2000);
    cdp.call("Emulation.setDeviceMetricsOverride", json!({"width":width,"height":captured_height,"deviceScaleFactor":1,"mobile":false}))
        .await?;
    let result = cdp
        .call(
            "Page.captureScreenshot",
            json!({"format":"png","captureBeyondViewport":false,"clip":{"x":0,"y":0,"width":width,"height":captured_height,"scale":1}}),
        )
        .await?;
    let screenshot = result["data"].as_str().ok_or_else(|| anyhow!("The preview browser returned no screenshot."))?.to_owned();
    ensure!(
        screenshot.len() <= 1800 * 1024,
        "The screenshot exceeds the tool image limit. Preview at a smaller width or simplify the page."
    );
    let console_messages = std::mem::take(&mut session.cdp.logs);
    session.shutdown().await;
    Ok(HtmlPreviewResult { width, content_height, captured_height, console_messages, missing_images: Vec::new(), screenshot })
}
struct Cdp {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    id: u64,
    logs: Vec<HtmlConsoleMessage>,
    page_url: String,
    loaded: bool,
}
impl Cdp {
    async fn next(&mut self) -> Result<Value> {
        loop {
            let frame = self.socket.next().await.ok_or_else(|| anyhow!("The preview browser disconnected."))??;
            if !frame.is_text() {
                continue;
            }
            let message: Value = serde_json::from_str(frame.to_text()?)?;
            let method = message["method"].as_str().unwrap_or("");
            if method == "Page.loadEventFired" {
                self.loaded = true;
            }
            let params = &message["params"];
            let log = match method {
                "Runtime.consoleAPICalled" => Some((
                    match params["type"].as_str().unwrap_or("log") {
                        "error" | "assert" => "error",
                        "warning" | "warn" => "warning",
                        "info" => "info",
                        _ => "log",
                    },
                    params["args"]
                        .as_array()
                        .map(|args| {
                            args.iter()
                                .map(|arg| {
                                    arg["value"]
                                        .as_str()
                                        .or_else(|| arg["description"].as_str())
                                        .map(str::to_owned)
                                        .unwrap_or_else(|| arg["value"].to_string())
                                })
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .unwrap_or_default(),
                )),
                "Runtime.exceptionThrown" => Some((
                    "error",
                    params
                        .pointer("/exceptionDetails/exception/description")
                        .or_else(|| params.pointer("/exceptionDetails/text"))
                        .and_then(Value::as_str)
                        .unwrap_or("Uncaught exception")
                        .to_owned(),
                )),
                "Log.entryAdded" => Some((
                    if params["entry"]["level"] == "error" { "error" } else { "warning" },
                    params["entry"]["text"].as_str().unwrap_or("").to_owned(),
                )),
                _ => None,
            };
            if let Some((level, text)) = log
                && self.logs.len() < 100
            {
                self.logs.push(HtmlConsoleMessage {
                    level: level.into(),
                    text: text.replace(&self.page_url, "page.html").chars().take(2000).collect(),
                });
            }
            return Ok(message);
        }
    }
    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.id += 1;
        let id = self.id;
        self.socket.send(Message::text(json!({"id":id,"method":method,"params":params}).to_string())).await?;
        loop {
            let message = self.next().await?;
            if message["id"].as_u64() == Some(id) {
                ensure!(message.get("error").is_none(), "Preview command {method} failed: {}", message["error"]);
                return Ok(message["result"].clone());
            }
        }
    }
}
