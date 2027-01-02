//! Reading a tab and acting on it: `page.js` in every frame, places in frames mapped to the tab,
//! and real input events.

use std::collections::HashMap;
use std::time::Duration;

use anyhow::{Context as _, Result, anyhow, bail, ensure};
use futures::future::BoxFuture;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::cdp::Cdp;
use super::digest::{Element, FrameKey, FramePage, Row, Snapshot};
use super::engine::{Frame, Tab};
use super::policy::{self, Facts, Key};

/// Frames read into one page. Pages with more are ads.
const MAX_FRAMES_READ: usize = 12;
const READ_TIMEOUT: Duration = Duration::from_secs(8);

/// The page put up a question that stops it until someone answers.
#[derive(Debug)]
pub(super) struct DialogOpen;

impl std::fmt::Display for DialogOpen {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the page shows a dialog that has to be answered first: use a dialog step")
    }
}

impl std::error::Error for DialogOpen {}

pub(super) fn mouse_event(kind: &str, x: f64, y: f64, button: &str, count: u8, modifiers: u8) -> Value {
    let buttons = match (kind, button) {
        ("mouseReleased", _) | (_, "none") => 0,
        (_, "right") => 2,
        (_, "middle") => 4,
        _ => 1,
    };
    json!({ "type": kind, "x": x, "y": y, "button": button, "buttons": buttons, "clickCount": count, "modifiers": modifiers, "pointerType": "mouse" })
}

/// A mouse button or a key that is down.
struct Held<'a> {
    page: Page<'a>,
    method: &'static str,
    end: Option<Value>,
}

impl Held<'_> {
    async fn let_go(mut self) -> Result<()> {
        let Some(end) = self.end.clone() else { return Ok(()) };
        let done = self.page.call(self.method, end).await.map(drop);
        self.end = None;
        done
    }
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        if let Some(end) = self.end.take() {
            self.page.cdp.send(Some(&self.page.tab.session), self.method, end);
        }
    }
}

/// Where a press lands, in the tab's own coordinates.
#[derive(Debug, Clone, Default)]
pub(super) struct Aim {
    pub x: f64,
    pub y: f64,
    pub facts: Facts,
    /// What the press lands on, when the element only holds it: a button in the middle of a dialog.
    pub under: Facts,
    /// The element's box: left, top, width, height.
    pub bounds: [f64; 4],
}

pub(super) enum Aimed {
    At(Box<Aim>),
    Gone,
    Hidden,
    /// Something lies on top: its role, name and element.
    Covered(Box<Facts>, Option<Element>),
}

#[derive(Deserialize)]
struct RawAim {
    #[serde(default)]
    gone: bool,
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    covered: Option<Value>,
    #[serde(default)]
    x: f64,
    #[serde(default)]
    y: f64,
    #[serde(default, rename = "box")]
    bounds: [f64; 4],
    #[serde(default)]
    facts: Option<Facts>,
    #[serde(default)]
    under: Option<Facts>,
}

#[derive(Clone, Copy)]
pub(super) struct Page<'a> {
    pub tab: &'a Tab,
    pub cdp: &'a Cdp,
}

/// How a frame's own coordinates become the tab's.
#[derive(Clone, Copy)]
struct Placement {
    left: f64,
    top: f64,
    scale: f64,
}

impl Placement {
    const TAB: Self = Self { left: 0.0, top: 0.0, scale: 1.0 };

    fn of(self, x: f64, y: f64) -> (f64, f64) {
        (self.left + x * self.scale, self.top + y * self.scale)
    }
}

impl<'a> Page<'a> {
    /// A command that a dialog, a crash or a closed tab must not leave hanging.
    async fn guarded(&self, session: &str, method: &str, params: Value, limit: Duration) -> Result<Value> {
        let stuck = |state: &super::engine::TabState| state.dialog.is_some() || state.closed || state.crashed;
        tokio::select! {
            biased;
            answer = self.cdp.call_within(Some(session), method, params, limit) => answer,
            _ = self.tab.until(limit + Duration::from_secs(1), stuck) => {
                let state = self.tab.state();
                if state.dialog.is_some() { Err(DialogOpen.into()) }
                else if state.closed { Err(anyhow!("the tab closed")) }
                else { Err(anyhow!("the page crashed. Open it again with koko_browser_open")) }
            }
        }
    }

    pub(super) async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.guarded(&self.tab.session, method, params, READ_TIMEOUT).await
    }

    /// Run an expression in the page itself.
    pub(super) async fn evaluate(&self, params: Value, limit: Duration) -> Result<Value> {
        self.guarded(&self.tab.session, "Runtime.evaluate", params, limit).await
    }

    /// Run one of `page.js`'s functions in a frame.
    pub(super) async fn run<T: DeserializeOwned>(&self, frame: &FrameKey, function: &str, args: &[Value]) -> Result<T> {
        let args = args.iter().map(Value::to_string).collect::<Vec<_>>().join(",");
        let expression = format!("__koko.{function}({args})");
        let params = json!({ "expression": expression, "contextId": frame.world, "returnByValue": true, "awaitPromise": true });
        let mut answer = self.guarded(&frame.session, "Runtime.evaluate", params, READ_TIMEOUT).await?;
        if let Some(problem) = answer.get("exceptionDetails") {
            tracing::debug!(target: "koko::browser", function, problem = %problem["exception"]["description"], "a page read failed");
            bail!("the page changed while it was being read. Try again");
        }
        Ok(serde_json::from_value(answer["result"]["value"].take())?)
    }

    pub(super) fn main(&self) -> Result<FrameKey> {
        self.key(&self.tab.target).context("the page is still starting. Try again in a moment")
    }

    fn key(&self, id: &str) -> Option<FrameKey> {
        let state = self.tab.state();
        let frame = state.frames.get(id)?;
        Some(FrameKey { id: id.to_owned(), session: frame.session.clone(), world: frame.world? })
    }

    /// Every frame that can be read now.
    pub(super) fn frames(&self) -> Vec<FrameKey> {
        let state = self.tab.state();
        state
            .frames
            .iter()
            .filter_map(|(id, frame)| Some(FrameKey { id: id.clone(), session: frame.session.clone(), world: frame.world? }))
            .collect()
    }

    /// Whether a frame still shows the document a reference was made in.
    pub(super) fn holds(&self, frame: &FrameKey) -> bool {
        self.key(&frame.id).as_ref() == Some(frame)
    }

    /// The main frame, waiting for a navigation that is just committing.
    pub(super) async fn main_ready(&self) -> Result<FrameKey> {
        let target = &self.tab.target;
        self.tab
            .until(Duration::from_secs(5), |state| {
                state.closed || state.dialog.is_some() || state.frames.get(target).is_some_and(|frame| frame.world.is_some())
            })
            .await;
        self.main()
    }

    /// The element in the parent that holds a frame, and the parent.
    async fn owner(&self, id: &str) -> Result<(FrameKey, u64)> {
        let frame: Frame = self.tab.state().frames.get(id).cloned().context("the frame is gone")?;
        let parent = self.key(frame.parent.as_deref().context("the frame has no parent")?).context("the frame's page is gone")?;
        if let Some((world, element)) = frame.owner.filter(|(world, _)| *world == parent.world) {
            debug_assert_eq!(world, parent.world);
            return Ok((parent, element));
        }
        let found = self.guarded(&parent.session, "DOM.getFrameOwner", json!({ "frameId": id }), READ_TIMEOUT).await?;
        let resolved = self
            .guarded(
                &parent.session,
                "DOM.resolveNode",
                json!({ "backendNodeId": found["backendNodeId"], "executionContextId": parent.world }),
                READ_TIMEOUT,
            )
            .await?;
        let object = resolved.pointer("/object/objectId").and_then(Value::as_str).context("the frame is gone")?;
        let answer = self
            .guarded(
                &parent.session,
                "Runtime.callFunctionOn",
                json!({ "objectId": object, "functionDeclaration": "function(){return __koko.idOf(this)}", "returnByValue": true }),
                READ_TIMEOUT,
            )
            .await?;
        self.cdp.send(Some(&parent.session), "Runtime.releaseObject", json!({ "objectId": object }));
        let element = answer.pointer("/result/value").and_then(Value::as_u64).context("the frame is gone")?;
        if let Some(frame) = self.tab.state().frames.get_mut(id) {
            frame.owner = Some((parent.world, element));
        }
        Ok((parent, element))
    }

    /// Where a frame sits in the tab. Scaled and nested frames, in their own process or not, add up.
    fn placement<'b>(&'b self, id: &'b str) -> BoxFuture<'b, Result<Placement>> {
        Box::pin(async move {
            if id == self.tab.target {
                return Ok(Placement::TAB);
            }
            let (parent, element) = self.owner(id).await?;
            let outer = self.placement(&parent.id).await?;
            // [left, top, width] of the frame's content on the parent's screen, and its width in its own units.
            let [left, top, width, own]: [f64; 4] = self.run(&parent, "frameBox", &[json!(element)]).await?;
            let scale = if own > 0.0 && width > 0.0 { width / own } else { 1.0 };
            let (left, top) = outer.of(left, top);
            Ok(Placement { left, top, scale: outer.scale * scale })
        })
    }

    /// Everything the tab shows, with the content of its frames where they stand.
    pub(super) async fn snapshot(&self) -> Result<Snapshot> {
        for attempt in 0..3 {
            let main = self.main_ready().await?;
            let epoch = self.tab.state().epoch;
            match self.run::<FramePage>(&main, "snapshot", &[]).await {
                Ok(page) => return Ok(self.with_frames(main, page, epoch).await),
                // The document went away under the read; its successor is on the way.
                Err(error) if error.is::<DialogOpen>() || attempt == 2 => return Err(error),
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
        bail!("the page keeps changing. Try again")
    }

    async fn with_frames(&self, main: FrameKey, page: FramePage, epoch: u64) -> Snapshot {
        let mut out = Snapshot {
            url: page.url.clone(),
            title: page.title.clone(),
            truncated: page.truncated,
            scroll: page.scroll,
            view: page.view,
            epoch,
            ..Default::default()
        };
        // The frames of the page by the element that holds them, read level by level.
        let mut pages: HashMap<(FrameKey, u64), (FrameKey, FramePage)> = HashMap::new();
        let mut level: Vec<(FrameKey, Vec<u64>)> = vec![(main.clone(), holders(&page))];
        while let Some((parent, shown)) = level.pop() {
            if shown.is_empty() || pages.len() >= MAX_FRAMES_READ {
                continue;
            }
            let children: Vec<String> = self
                .tab
                .state()
                .frames
                .iter()
                .filter(|(_, frame)| frame.parent.as_deref() == Some(&parent.id))
                .map(|(id, _)| id.clone())
                .collect();
            let reads = children.iter().take(MAX_FRAMES_READ).map(|id| async {
                let (_, element) = self.owner(id).await.ok()?;
                if !shown.contains(&element) {
                    return None;
                }
                let key = self.key(id)?;
                let page = tokio::time::timeout(
                    Duration::from_secs(2),
                    self.run::<FramePage>(&key, "snapshot", &[json!({ "nodes": 8000, "rows": 400 })]),
                )
                .await
                .ok()?
                .ok()?;
                Some((element, key, page))
            });
            for (element, key, page) in futures::future::join_all(reads).await.into_iter().flatten() {
                level.push((key.clone(), holders(&page)));
                pages.insert((parent.clone(), element), (key, page));
            }
        }
        assemble(main, page.rows, false, &mut pages, &mut out);
        out
    }

    /// Bring an element into view and find where to press it.
    pub(super) async fn aim(&self, element: &Element) -> Result<Aimed> {
        if !self.holds(&element.frame) {
            return Ok(Aimed::Gone);
        }
        let raw: RawAim = self.run(&element.frame, "aim", &[json!(element.id)]).await?;
        if raw.gone {
            return Ok(Aimed::Gone);
        }
        if raw.hidden {
            return Ok(Aimed::Hidden);
        }
        if let Some(cover) = raw.covered {
            let id = cover["id"].as_u64().map(|id| Element { frame: element.frame.clone(), id });
            return Ok(Aimed::Covered(Box::new(serde_json::from_value(cover).unwrap_or_default()), id));
        }
        // A frame's page scrolls the pages around it from its own process, which takes a moment to land.
        let mut last = None;
        for _ in 0..12 {
            let place = self.placement(&element.frame.id).await?;
            let (x, y) = place.of(raw.x, raw.y);
            let now = (x.round() as i64, y.round() as i64);
            if last != Some(now) && element.frame.id != self.tab.target {
                last = Some(now);
                tokio::time::sleep(Duration::from_millis(40)).await;
                continue;
            }
            if let Some(cover) = self.above(&element.frame.id, x, y).await? {
                return Ok(cover);
            }
            let [left, top, width, height] = raw.bounds;
            let corner = place.of(left, top);
            let (mut facts, mut under) = (raw.facts.unwrap_or_default(), raw.under.unwrap_or_default());
            if !facts.card || !under.card {
                let card = self.card_in_tab().await;
                facts.card |= card;
                under.card |= card;
            }
            return Ok(Aimed::At(Box::new(Aim {
                x,
                y,
                facts,
                under,
                bounds: [corner.0, corner.1, width * place.scale, height * place.scale],
            })));
        }
        Ok(Aimed::Hidden)
    }

    /// What keeps a place in a frame from being pressed: each page around the frame must have it on top there too.
    async fn above(&self, frame: &str, x: f64, y: f64) -> Result<Option<Aimed>> {
        let mut inner = frame.to_owned();
        while inner != self.tab.target {
            let (parent, holder) = self.owner(&inner).await?;
            let outer = self.placement(&parent.id).await?;
            let hit: Option<Hit> =
                self.run(&parent, "at", &[json!((x - outer.left) / outer.scale), json!((y - outer.top) / outer.scale)]).await?;
            match hit {
                Some(hit) if hit.id == holder => inner = parent.id,
                Some(hit) => {
                    return Ok(Some(Aimed::Covered(Box::new(hit.facts.unwrap_or_default()), Some(Element { frame: parent, id: hit.id }))));
                }
                None => return Ok(Some(Aimed::Hidden)),
            }
        }
        Ok(None)
    }

    /// An element's box in the tab, as it is.
    pub(super) async fn bounds(&self, element: &Element) -> Result<[f64; 4]> {
        ensure!(self.holds(&element.frame), "it is gone. Read the page again");
        let bounds: Option<[f64; 4]> = self.run(&element.frame, "boxOf", &[json!(element.id)]).await?;
        let [left, top, width, height] = bounds.filter(|bounds| bounds[2] >= 1.0 && bounds[3] >= 1.0).context("it is not visible now")?;
        let place = self.placement(&element.frame.id).await?;
        let (left, top) = place.of(left, top);
        Ok([left, top, width * place.scale, height * place.scale])
    }

    /// What a field holds.
    pub(super) async fn value(&self, element: &Element) -> Option<String> {
        self.run::<Option<String>>(&element.frame, "valueNow", &[json!(element.id)]).await.ok().flatten()
    }

    /// What is at a place of the tab, through its frames, with the frame that has it.
    pub(super) async fn at(&self, x: f64, y: f64) -> Result<Option<(Element, Facts)>> {
        let mut frame = self.main_ready().await?;
        let (mut px, mut py) = (x, y);
        loop {
            let Some(hit) = self.run::<Option<Hit>>(&frame, "at", &[json!(px), json!(py)]).await? else { return Ok(None) };
            let mut facts = hit.facts.unwrap_or_default();
            if facts.tag != "IFRAME" && facts.role != "frame" {
                if !facts.card {
                    facts.card = self.card_in_tab().await;
                }
                return Ok(Some((Element { frame, id: hit.id }, facts)));
            }
            let children: Vec<String> = self
                .tab
                .state()
                .frames
                .iter()
                .filter(|(_, child)| child.parent.as_deref() == Some(&frame.id))
                .map(|(id, _)| id.clone())
                .collect();
            let mut inside = None;
            for id in children {
                if self.owner(&id).await.is_ok_and(|(_, element)| element == hit.id) {
                    inside = self.key(&id);
                    break;
                }
            }
            // A frame that cannot be read is judged as the unknown it is.
            let Some(next) = inside else { return Ok(Some((Element { frame, id: hit.id }, facts))) };
            let place = self.placement(&next.id).await?;
            (px, py) = ((x - place.left) / place.scale, (y - place.top) / place.scale);
            frame = next;
        }
    }

    /// The frame and facts of what has the keyboard.
    pub(super) async fn focused(&self) -> Result<Option<(FrameKey, Facts)>> {
        for frame in self.frames() {
            if self.run::<bool>(&frame, "active", &[]).await.unwrap_or(false) {
                let facts: Option<Facts> = self.run(&frame, "facts", &[Value::Null]).await?;
                let Some(mut facts) = facts else { return Ok(None) };
                if !facts.card {
                    facts.card = self.card_in_tab().await;
                }
                return Ok(Some((frame, facts)));
            }
        }
        Ok(None)
    }

    /// Whether card details are shown anywhere in the tab, gathered fresh on each gesture so no stale
    /// signal carries over a navigation. Card fields often live in a frame of another origin, and a
    /// payment frame still loading shows an empty document, so the button's own document is not enough.
    /// A shown frame that cannot be read counts, as what cannot be read counts as serious.
    async fn card_in_tab(&self) -> bool {
        let reads = self.frames().into_iter().map(|frame| async move {
            if !self.shown(&frame.id).await {
                return false;
            }
            tokio::time::timeout(Duration::from_secs(2), self.run::<bool>(&frame, "cardPresent", &[]))
                .await
                .map_or(true, |read| read.unwrap_or(true))
        });
        futures::future::join_all(reads).await.into_iter().any(|card| card)
    }

    /// Whether a frame is shown in the pages around it, all the way to the tab.
    fn shown<'b>(&'b self, id: &'b str) -> BoxFuture<'b, bool> {
        Box::pin(async move {
            if id == self.tab.target {
                return true;
            }
            // A frame whose holder cannot be found is not counted on its own; a payment frame is
            // still named by the page around it, which the scan reads.
            let Ok((parent, element)) = self.owner(id).await else { return false };
            self.run::<bool>(&parent, "frameShown", &[json!(element)]).await.unwrap_or(false) && self.shown(&parent.id).await
        })
    }

    // ---- input ----

    pub(super) async fn mouse(&self, kind: &str, x: f64, y: f64, button: &str, count: u8, modifiers: u8) -> Result<()> {
        self.call("Input.dispatchMouseEvent", mouse_event(kind, x, y, button, count, modifiers)).await.map(drop)
    }

    pub(super) async fn click(&self, x: f64, y: f64, button: &str, count: u8, modifiers: u8) -> Result<()> {
        self.mouse("mouseMoved", x, y, "none", 0, modifiers).await?;
        for press in 1..=count.max(1) {
            let held = self.hold("Input.dispatchMouseEvent", mouse_event("mouseReleased", x, y, button, press, modifiers));
            self.mouse("mousePressed", x, y, button, press, modifiers).await?;
            held.let_go().await?;
        }
        Ok(())
    }

    /// What ends a press that is about to begin. It is sent even when the call is cut short in between, so the user
    /// never takes over a page with a button or a key held down.
    fn hold(&self, method: &'static str, end: Value) -> Held<'_> {
        Held { page: Page { tab: self.tab, cdp: self.cdp }, method, end: Some(end) }
    }

    pub(super) async fn press_key(&self, modifiers: u8, key: &Key) -> Result<()> {
        let mut down =
            json!({ "type": "rawKeyDown", "key": key.key, "code": key.code, "windowsVirtualKeyCode": key.vk, "modifiers": modifiers });
        // A chord types nothing; shift alone still does.
        if let Some(text) = key.text.as_ref().filter(|_| modifiers & !policy::SHIFT == 0) {
            down["type"] = json!("keyDown");
            down["text"] = json!(text);
        }
        if let Some(command) = policy::edit_command(modifiers, key) {
            down["commands"] = json!([command]);
        }
        let up = json!({ "type": "keyUp", "key": key.key, "code": key.code, "windowsVirtualKeyCode": key.vk, "modifiers": modifiers });
        let held = self.hold("Input.dispatchKeyEvent", up);
        self.call("Input.dispatchKeyEvent", down).await?;
        held.let_go().await
    }

    /// Put text in at once, as a paste or an input method would.
    pub(super) async fn insert(&self, text: &str) -> Result<()> {
        self.call("Input.insertText", json!({ "text": text })).await.map(drop)
    }

    /// Type key by key, for pages that listen to keys.
    pub(super) async fn type_keys(&self, text: &str) -> Result<()> {
        for c in text.chars() {
            match if c == '\n' { policy::key("Enter") } else { policy::key(&c.to_string()) } {
                Some(key) if key.vk != 0 => {
                    let shift = if c.is_uppercase() { policy::SHIFT } else { 0 };
                    self.press_key(shift, &key).await?;
                }
                _ => self.insert(&c.to_string()).await?,
            }
        }
        Ok(())
    }

    pub(super) async fn wheel(&self, x: f64, y: f64, dx: f64, dy: f64) -> Result<()> {
        self.call("Input.dispatchMouseEvent", json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy })).await.map(drop)
    }

    /// Drag from one place to another. Pages that use the browser's own drag and drop get its events too.
    pub(super) async fn drag(&self, from: (f64, f64), to: (f64, f64)) -> Result<()> {
        self.tab.state().drag = None;
        // Off again however this ends: the user's own drags belong to the page.
        let _off = self.hold("Input.setInterceptDrags", json!({ "enabled": false }));
        self.call("Input.setInterceptDrags", json!({ "enabled": true })).await?;
        self.drag_steps(from, to).await
    }

    async fn drag_steps(&self, from: (f64, f64), to: (f64, f64)) -> Result<()> {
        self.mouse("mouseMoved", from.0, from.1, "none", 0, 0).await?;
        // Cut short, it lets go where it began, which drops nothing anywhere.
        let mut held = self.hold("Input.dispatchMouseEvent", mouse_event("mouseReleased", from.0, from.1, "left", 1, 0));
        self.mouse("mousePressed", from.0, from.1, "left", 1, 0).await?;
        const STEPS: u32 = 8;
        for step in 1..=STEPS {
            let part = f64::from(step) / f64::from(STEPS);
            let (x, y) = (from.0 + (to.0 - from.0) * part, from.1 + (to.1 - from.1) * part);
            // The browser holds an answer back while a drag it hands to us begins.
            tokio::select! {
                done = self.mouse("mouseMoved", x, y, "left", 1, 0) => done?,
                true = self.tab.until(Duration::from_secs(2), |state| state.drag.is_some()) => {}
            }
            if self.tab.until(Duration::from_millis(if step == 1 { 60 } else { 0 }), |state| state.drag.is_some()).await {
                break;
            }
        }
        let data = self.tab.state().drag.take();
        if let Some(data) = data {
            for kind in ["dragEnter", "dragOver", "drop"] {
                self.drag_event(kind, to.0, to.1, &data).await?;
            }
        }
        held.end = Some(mouse_event("mouseReleased", to.0, to.1, "left", 1, 0));
        held.let_go().await
    }

    async fn drag_event(&self, kind: &str, x: f64, y: f64, data: &Value) -> Result<()> {
        self.call("Input.dispatchDragEvent", json!({ "type": kind, "x": x, "y": y, "data": data })).await.map(drop)
    }

    /// Put files in a file box.
    pub(super) async fn upload(&self, element: &Element, files: &[String]) -> Result<()> {
        let object = self
            .guarded(
                &element.frame.session,
                "Runtime.evaluate",
                json!({ "expression": format!("__koko.element({})", element.id), "contextId": element.frame.world }),
                READ_TIMEOUT,
            )
            .await?;
        let object = object.pointer("/result/objectId").and_then(Value::as_str).context("the file box is gone")?.to_owned();
        self.guarded(&element.frame.session, "DOM.setFileInputFiles", json!({ "files": files, "objectId": object }), READ_TIMEOUT).await?;
        self.cdp.send(Some(&element.frame.session), "Runtime.releaseObject", json!({ "objectId": object }));
        Ok(())
    }

    /// Put files in the box the page just opened a chooser for.
    pub(super) async fn upload_to_chooser(&self, files: &[String]) -> Result<()> {
        let node = self.tab.state().chooser.take();
        let node = node.context("the page has not asked for a file. Name the file box with into")?;
        self.call("DOM.setFileInputFiles", json!({ "files": files, "backendNodeId": node })).await.map(drop)
    }

    /// A JPEG of part of the page (`[left, top, width, height]` in document pixels), at most `edge` across.
    pub(super) async fn picture(&self, area: [f64; 4], edge: f64, beyond: bool) -> Result<(String, f64)> {
        let [x, y, width, height] = area;
        ensure!(width >= 1.0 && height >= 1.0, "there is nothing to picture there");
        let scale = (edge / width.max(height)).min(1.0);
        let params = json!({
            "format": "jpeg", "quality": 75, "captureBeyondViewport": beyond, "optimizeForSpeed": true,
            "clip": { "x": x, "y": y, "width": width, "height": height, "scale": scale },
        });
        let mut answer = self.guarded(&self.tab.session, "Page.captureScreenshot", params, Duration::from_secs(15)).await?;
        let Value::String(data) = answer["data"].take() else { bail!("no picture came back. Try again") };
        Ok((data, scale))
    }
}

#[derive(Deserialize)]
struct Hit {
    id: u64,
    #[serde(default)]
    facts: Option<Facts>,
}

fn holders(page: &FramePage) -> Vec<u64> {
    page.rows.iter().filter(|row| row.role == "frame").filter_map(|row| row.id).collect()
}

/// Rows in reading order, each frame's content after the element that holds it.
fn assemble(key: FrameKey, rows: Vec<Row>, modal: bool, pages: &mut HashMap<(FrameKey, u64), (FrameKey, FramePage)>, out: &mut Snapshot) {
    let frame = out.frames.len();
    out.frames.push(key.clone());
    for mut row in rows {
        row.frame = frame;
        row.modal |= modal;
        let inside = row.id.filter(|_| row.role == "frame").and_then(|id| pages.remove(&(key.clone(), id)));
        let modal = row.modal;
        // A nameless frame says nothing its content does not.
        if row.role != "frame" || inside.is_none() || !row.name.is_empty() {
            out.rows.push(row);
        }
        if let Some((child, page)) = inside {
            out.truncated |= page.truncated;
            assemble(child, page.rows, modal, pages, out);
        }
    }
}
