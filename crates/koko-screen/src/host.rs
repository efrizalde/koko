//! The helper's work: answers each request for a picture when there is something new, and passes on mouse and keys as
//! they come.

use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use anyhow::Result;
use koko_protocol::{ScreenButton, ScreenDisplay, ScreenInput, ScreenPointer, ScreenQuality};

use crate::picture::{Picture, Pixels, Stream};
use crate::wire::{Frame, Head, News, Order, Part};

/// Between looks at a display while things move, and once nothing has for a while.
const BUSY_LOOK: Duration = Duration::from_millis(12);
const QUIET_LOOK: Duration = Duration::from_millis(45);
const QUIET_AFTER: Duration = Duration::from_secs(3);
/// Between pictures.
const PICTURE_GAP: Duration = Duration::from_millis(33);
const LIGHT_PICTURE_GAP: Duration = Duration::from_millis(125);
/// The viewer knows where it put the pointer itself; only somebody else moving it is news.
const OWN_POINTER: Duration = Duration::from_millis(400);
/// How long it is said that the last click or key was not taken.
const REFUSED_FOR: Duration = Duration::from_secs(4);

/// What a look at a display found.
pub(crate) enum Look<'a> {
    /// Nothing new since the last look.
    Same,
    /// The lock or permission screen is up, which only the system may see.
    #[cfg_attr(target_os = "linux", allow(dead_code, reason = "an X11 lock screen is a window like any other"))]
    Covered,
    Picture(Pixels<'a>),
}

/// One operating system's screen, mouse and keyboard. All of it runs on one thread.
pub(crate) trait Screen {
    fn displays(&mut self) -> Result<Vec<ScreenDisplay>>;
    /// Look at a display. `fresh` asks for its pixels even when nothing changed; `room` is what the viewer can use,
    /// for a system that scales by itself.
    fn look(&mut self, display: u32, room: (u32, u32), fresh: bool) -> Result<Look<'_>>;
    fn pointer(&mut self, display: u32) -> Option<ScreenPointer>;
    fn act(&mut self, display: u32, event: &ScreenInput) -> Result<()>;
    /// Least time between two looks, for a system where a look is costly.
    fn rhythm(&self) -> Duration {
        Duration::ZERO
    }
}

struct Wanted {
    display: Option<u32>,
    room: (u32, u32),
    quality: ScreenQuality,
    until: Instant,
}

pub(crate) struct Host<S> {
    screen: S,
    control: bool,
    stopped: Arc<AtomicBool>,
    wanted: VecDeque<Wanted>,
    displays: Vec<ScreenDisplay>,
    display: Option<u32>,
    stream: Stream,
    pointer: Option<ScreenPointer>,
    covered: bool,
    problem: Option<String>,
    /// Why the last click or key was not taken.
    refused: Option<(String, Instant)>,
    /// What the viewer was told is wrong.
    said: Option<String>,
    fresh: bool,
    held: HashSet<ScreenButton>,
    last_look: Option<Instant>,
    last_picture: Option<Instant>,
    last_change: Instant,
    last_input: Option<Instant>,
}

impl<S: Screen> Host<S> {
    pub(crate) fn new(screen: S, control: bool, stopped: Arc<AtomicBool>) -> Self {
        Self {
            screen,
            control,
            stopped,
            wanted: VecDeque::new(),
            displays: Vec::new(),
            display: None,
            stream: Stream::default(),
            pointer: None,
            covered: false,
            problem: None,
            refused: None,
            said: None,
            fresh: true,
            held: HashSet::new(),
            last_look: None,
            last_picture: None,
            last_change: Instant::now(),
            last_input: None,
        }
    }

    /// Serve until the orders end or Stop is pressed, then let go of what is held.
    pub(crate) fn run(&mut self, orders: &Receiver<Option<Order>>, mut answer: impl FnMut(News, Vec<u8>) -> Result<()>) -> Result<()> {
        let served = self.serve(orders, &mut answer);
        self.let_go();
        served
    }

    fn serve(&mut self, orders: &Receiver<Option<Order>>, answer: &mut impl FnMut(News, Vec<u8>) -> Result<()>) -> Result<()> {
        loop {
            let order = if self.wanted.is_empty() {
                orders.recv().map_err(|_| RecvTimeoutError::Disconnected)
            } else {
                orders.recv_timeout(self.next_look().saturating_duration_since(Instant::now()))
            };
            match order {
                Ok(Some(order)) if !self.stopped() => self.take(order),
                Err(RecvTimeoutError::Timeout) if !self.stopped() => {}
                _ => return Ok(()),
            }
            let now = Instant::now();
            if !self.wanted.is_empty()
                && now >= self.next_look()
                && let Some((frame, body)) = self.look(now)
            {
                self.wanted.pop_front();
                answer(News::Frame(frame), body)?;
            }
        }
    }

    fn stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    fn next_look(&self) -> Instant {
        // Nothing seen yet: a moment that has passed.
        let Some(last) = self.last_look else { return self.last_change };
        let light = self.wanted.front().is_some_and(|wanted| wanted.quality == ScreenQuality::Light);
        let gap = if light { LIGHT_PICTURE_GAP } else { PICTURE_GAP };
        let quiet = last.saturating_duration_since(self.last_change.max(self.last_input.unwrap_or(self.last_change))) > QUIET_AFTER;
        let look = last + if quiet { QUIET_LOOK } else { BUSY_LOOK }.max(self.screen.rhythm());
        self.last_picture.map_or(look, |picture| look.max(picture + gap))
    }

    fn take(&mut self, order: Order) {
        let now = Instant::now();
        match order {
            Order::Start { .. } => {}
            Order::Next { after, display, width, height, quality, wait_ms } => {
                match after {
                    Some(seq) if seq <= self.stream.seq() => self.stream.arrived(seq, now),
                    // It has nothing, or a picture of an earlier helper.
                    _ => {
                        self.stream.restart();
                        self.fresh = true;
                        self.pointer = None;
                    }
                }
                let room = (width, height);
                // The newest request says how the view is now; those that still wait were asked by an earlier one.
                for waiting in &mut self.wanted {
                    if waiting.room != room {
                        self.fresh = true;
                    }
                    (waiting.display, waiting.room, waiting.quality) = (display, room, quality);
                }
                self.wanted.push_back(Wanted { display, room, quality, until: now + Duration::from_millis(wait_ms) });
            }
            Order::Input { display, events } => {
                if !self.control {
                    return;
                }
                self.last_input = Some(now);
                let Some(display) = self.pick(display) else { return };
                for event in events {
                    if self.stopped() {
                        return;
                    }
                    match &event {
                        ScreenInput::Press { button, .. } => self.held.insert(*button),
                        ScreenInput::Release { button, .. } => self.held.remove(button),
                        _ => false,
                    };
                    // A move says nothing about whether the click before it was taken.
                    match self.screen.act(display, &event) {
                        Err(error) => self.refused = Some((format!("{error:#}"), now)),
                        Ok(()) if !matches!(event, ScreenInput::Move { .. }) => self.refused = None,
                        Ok(()) => {}
                    }
                }
            }
        }
    }

    /// Buttons still down when the connection ends would stay down for whoever sits at the computer.
    fn let_go(&mut self) {
        let Some(display) = self.pick(self.display) else { return };
        let at = self.screen.pointer(display).map_or((0.5, 0.5), |pointer| (pointer.x, pointer.y));
        for button in std::mem::take(&mut self.held) {
            let _ = self.screen.act(display, &ScreenInput::Release { x: at.0, y: at.1, button });
        }
    }

    /// The display asked for, or the main one when it is not there (any more).
    fn pick(&mut self, wanted: Option<u32>) -> Option<u32> {
        if self.displays.is_empty() {
            self.displays = self.screen.displays().unwrap_or_default();
        }
        wanted
            .filter(|id| self.displays.iter().any(|display| display.id == *id))
            .or_else(|| self.displays.iter().find(|display| display.primary).or(self.displays.first()).map(|display| display.id))
    }

    /// The answer to the oldest request, once there is one.
    fn look(&mut self, now: Instant) -> Option<(Frame, Vec<u8>)> {
        self.last_look = Some(now);
        let (room, quality, until, display) =
            self.wanted.front().map(|wanted| (wanted.room, wanted.quality, wanted.until, wanted.display))?;
        let before = (self.covered, self.said.clone(), self.displays.clone());
        if self.fresh || self.covered || self.problem.is_some() {
            match self.screen.displays() {
                Ok(displays) => self.displays = displays,
                Err(error) => self.problem = Some(format!("{error:#}")),
            }
        }
        let mut picture = None;
        if let Some(display) = self.pick(display) {
            if self.display != Some(display) {
                self.display = Some(display);
                self.stream.restart();
                self.fresh = true;
                self.pointer = None;
            }
            picture = self.picture(display, room, quality, now);
        }
        let pointer = self.display.and_then(|display| self.screen.pointer(display));
        let own = self.last_input.is_some_and(|at| now.saturating_duration_since(at) < OWN_POINTER);
        let moved = pointer != self.pointer && (!own || pointer.map(|now| now.shape) != self.pointer.map(|was| was.shape));
        self.refused.take_if(|(_, at)| now.saturating_duration_since(*at) > REFUSED_FOR);
        self.said = self.problem.clone().or_else(|| self.refused.as_ref().map(|(why, _)| why.clone()));
        let news = picture.is_some() || moved || before != (self.covered, self.said.clone(), self.displays.clone());
        if !news && now < until {
            return None;
        }
        self.pointer = pointer;
        if picture.is_some() {
            self.last_picture = Some(now);
        }
        let mut body = Vec::new();
        let picture = picture.map(|picture| Head {
            seq: picture.seq,
            display: self.display.unwrap_or_default(),
            width: picture.width,
            height: picture.height,
            whole: picture.whole,
            tiles: picture
                .tiles
                .iter()
                .map(|tile| {
                    body.extend_from_slice(&tile.jpeg);
                    Part { x: tile.x, y: tile.y, width: tile.width, height: tile.height, bytes: tile.jpeg.len() }
                })
                .collect(),
        });
        let frame = Frame { displays: self.displays.clone(), picture, pointer, covered: self.covered, problem: self.said.clone() };
        Some((frame, body))
    }

    fn picture(&mut self, display: u32, room: (u32, u32), quality: ScreenQuality, now: Instant) -> Option<Picture> {
        let found = match self.screen.look(display, room, self.fresh) {
            Ok(Look::Same) => Ok(None),
            Ok(Look::Covered) => {
                self.covered = true;
                // What was there before it is not what is there after it.
                self.fresh = true;
                self.stream.restart();
                return None;
            }
            Ok(Look::Picture(pixels)) => {
                self.covered = false;
                self.stream.changed(pixels, room, quality, now)
            }
            Err(error) => Err(error),
        };
        match found {
            Ok(picture) => {
                self.fresh = false;
                self.problem = None;
                if picture.is_some() {
                    self.last_change = now;
                    return picture;
                }
            }
            Err(error) => {
                self.problem = Some(format!("{error:#}"));
                self.fresh = true;
                self.stream.restart();
                return None;
            }
        }
        if self.stream.unfinished(quality) { self.stream.sharper(quality, now).ok().flatten() } else { None }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::mpsc;

    use koko_protocol::ScreenPointerShape;

    use super::*;

    #[derive(Default)]
    struct Shared {
        /// Bumped to change the picture.
        color: u8,
        covered: bool,
        broken: bool,
        pointer: f64,
        acts: Vec<(u32, ScreenInput)>,
        looks: usize,
    }

    struct Fake {
        shared: Arc<Mutex<Shared>>,
        seen: Option<u8>,
        data: Vec<u8>,
    }

    impl Screen for Fake {
        fn displays(&mut self) -> Result<Vec<ScreenDisplay>> {
            let display = |id, primary| ScreenDisplay { id, name: format!("Display {id}"), width: 300, height: 200, primary };
            Ok(vec![display(1, false), display(2, true)])
        }

        fn look(&mut self, _display: u32, _room: (u32, u32), fresh: bool) -> Result<Look<'_>> {
            let mut shared = self.shared.lock().unwrap();
            shared.looks += 1;
            anyhow::ensure!(!shared.broken, "the display went away");
            if shared.covered {
                return Ok(Look::Covered);
            }
            if !fresh && self.seen == Some(shared.color) {
                return Ok(Look::Same);
            }
            self.seen = Some(shared.color);
            self.data = vec![shared.color; 300 * 200 * 4];
            Ok(Look::Picture(Pixels { width: 300, height: 200, stride: 1200, data: &self.data }))
        }

        fn pointer(&mut self, _display: u32) -> Option<ScreenPointer> {
            Some(ScreenPointer { x: self.shared.lock().unwrap().pointer, y: 0.5, shape: ScreenPointerShape::Arrow })
        }

        fn act(&mut self, display: u32, event: &ScreenInput) -> Result<()> {
            if matches!(event, ScreenInput::Key { key, .. } if key == "f24") {
                anyhow::bail!("no such key");
            }
            self.shared.lock().unwrap().acts.push((display, event.clone()));
            Ok(())
        }
    }

    struct Running {
        shared: Arc<Mutex<Shared>>,
        orders: Option<mpsc::Sender<Option<Order>>>,
        stopped: Arc<AtomicBool>,
        answers: mpsc::Receiver<(Frame, usize)>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    fn start(control: bool) -> Running {
        let shared = Arc::new(Mutex::new(Shared::default()));
        let (orders, taken) = mpsc::channel();
        let (sender, answers) = mpsc::channel();
        let screen = Fake { shared: shared.clone(), seen: None, data: Vec::new() };
        let stopped = Arc::new(AtomicBool::new(false));
        let flag = stopped.clone();
        let thread = std::thread::spawn(move || {
            Host::new(screen, control, flag)
                .run(&taken, |news, body| {
                    if let News::Frame(frame) = news {
                        let _ = sender.send((frame, body.len()));
                    }
                    Ok(())
                })
                .unwrap();
        });
        Running { shared, orders: Some(orders), stopped, answers, thread: Some(thread) }
    }

    impl Running {
        fn order(&self, order: Order) {
            self.orders.as_ref().unwrap().send(Some(order)).unwrap();
        }

        fn next(&self, after: Option<u64>, wait_ms: u64) -> (Frame, usize) {
            self.ask(after, wait_ms);
            self.answer()
        }

        fn ask(&self, after: Option<u64>, wait_ms: u64) {
            self.order(Order::Next { after, display: None, width: 4000, height: 4000, quality: ScreenQuality::Sharp, wait_ms });
        }

        fn answer(&self) -> (Frame, usize) {
            self.answers.recv_timeout(Duration::from_secs(10)).unwrap()
        }

        fn end(&mut self) {
            self.orders = None;
            self.thread.take().unwrap().join().unwrap();
        }
    }

    #[test]
    fn a_request_is_answered_when_something_changes_and_not_before() {
        let mut running = start(true);
        let (first, bytes) = running.next(None, 60_000);
        let picture = first.picture.unwrap();
        assert!(picture.whole);
        assert_eq!(picture.display, 2, "the main display");
        assert_eq!(picture.tiles.iter().map(|tile| tile.bytes).sum::<usize>(), bytes);
        assert_eq!(first.displays.len(), 2);

        running.ask(Some(picture.seq), 60_000);
        assert!(running.answers.recv_timeout(Duration::from_millis(150)).is_err());
        running.shared.lock().unwrap().color = 9;
        let next = running.answer().0.picture.unwrap();
        assert!(!next.whole);
        assert_eq!(next.seq, picture.seq + 1);

        // Nothing happens: the request ends empty.
        let (empty, _) = running.next(Some(next.seq), 60);
        assert_eq!((empty.picture, empty.covered), (None, false));
        // The picture number of an earlier helper asks for everything.
        assert!(running.next(Some(77), 60_000).0.picture.unwrap().whole);
        running.end();
    }

    #[test]
    fn requests_that_wait_together_are_answered_one_change_each() {
        let mut running = start(true);
        let seq = running.next(None, 60_000).0.picture.unwrap().seq;
        running.ask(Some(seq), 60_000);
        running.ask(Some(seq), 60_000);
        running.shared.lock().unwrap().color = 1;
        assert_eq!(running.answer().0.picture.unwrap().seq, seq + 1);
        assert!(running.answers.recv_timeout(Duration::from_millis(100)).is_err());
        running.shared.lock().unwrap().color = 2;
        assert_eq!(running.answer().0.picture.unwrap().seq, seq + 2);
        running.end();
    }

    #[test]
    fn a_view_that_changes_size_is_shown_at_once() {
        let mut running = start(true);
        let seq = running.next(None, 60_000).0.picture.unwrap().seq;
        running.ask(Some(seq), 60_000);
        let smaller =
            Order::Next { after: Some(seq), display: None, width: 150, height: 150, quality: ScreenQuality::Sharp, wait_ms: 60_000 };
        running.order(smaller);
        let picture = running.answer().0.picture.unwrap();
        assert_eq!((picture.width, picture.height, picture.whole), (150, 100, true));
        running.end();
    }

    #[test]
    fn nobody_watching_means_nobody_looking() {
        let mut running = start(true);
        running.next(None, 60_000);
        let looks = running.shared.lock().unwrap().looks;
        std::thread::sleep(Duration::from_millis(120));
        assert_eq!(running.shared.lock().unwrap().looks, looks);
        running.end();
    }

    #[test]
    fn a_covered_or_broken_screen_is_said_and_comes_back_whole() {
        let mut running = start(true);
        let seq = running.next(None, 60_000).0.picture.unwrap().seq;
        running.shared.lock().unwrap().covered = true;
        let (covered, _) = running.next(Some(seq), 60_000);
        assert!(covered.covered && covered.picture.is_none());
        running.shared.lock().unwrap().covered = false;
        let (back, _) = running.next(Some(seq), 60_000);
        assert!(!back.covered && back.picture.unwrap().whole);
        running.shared.lock().unwrap().broken = true;
        assert_eq!(running.next(Some(seq + 1), 60_000).0.problem.unwrap(), "the display went away");
        running.shared.lock().unwrap().broken = false;
        let (back, _) = running.next(Some(seq + 1), 60_000);
        assert!(back.problem.is_none() && back.picture.unwrap().whole);
        running.end();
    }

    #[test]
    fn a_pointer_someone_else_moves_is_news() {
        let mut running = start(true);
        let seq = running.next(None, 60_000).0.picture.unwrap().seq;
        running.shared.lock().unwrap().pointer = 0.7;
        assert_eq!(running.next(Some(seq), 60_000).0.pointer.unwrap().x, 0.7);
        // The viewer's own move is not.
        running.order(Order::Input { display: None, events: vec![ScreenInput::Move { x: 0.2, y: 0.5 }] });
        running.shared.lock().unwrap().pointer = 0.2;
        running.ask(Some(seq), 60_000);
        assert!(running.answers.recv_timeout(Duration::from_millis(150)).is_err());
        running.end();
    }

    #[test]
    fn a_button_left_down_is_let_go_at_the_end() {
        let press = |button| ScreenInput::Press { x: 0.1, y: 0.1, button, count: 1, modifiers: vec![] };
        let mut running = start(true);
        running.order(Order::Input { display: Some(1), events: vec![press(ScreenButton::Left), press(ScreenButton::Right)] });
        running
            .order(Order::Input { display: Some(1), events: vec![ScreenInput::Release { x: 0.1, y: 0.1, button: ScreenButton::Right }] });
        running.end();
        let acts = &running.shared.lock().unwrap().acts;
        assert_eq!(acts.len(), 4);
        assert!(matches!(acts[3].1, ScreenInput::Release { button: ScreenButton::Left, .. }));
    }

    #[test]
    fn after_stop_nothing_that_waits_is_done() {
        let mut running = start(true);
        running.order(Order::Input {
            display: None,
            events: vec![ScreenInput::Press { x: 0.1, y: 0.1, button: ScreenButton::Left, count: 1, modifiers: vec![] }],
        });
        running.next(None, 60_000);
        running.stopped.store(true, Ordering::SeqCst);
        running.order(Order::Input { display: None, events: vec![ScreenInput::Text { text: "late".into() }] });
        running.thread.take().unwrap().join().unwrap();
        let acts = &running.shared.lock().unwrap().acts;
        assert_eq!(acts.len(), 2);
        assert!(matches!(acts[1].1, ScreenInput::Release { .. }));
    }

    #[test]
    fn a_key_that_is_not_taken_is_said_until_one_is() {
        let key = |key: &str| Order::Input { display: None, events: vec![ScreenInput::Key { key: key.into(), modifiers: vec![] }] };
        let mut running = start(true);
        let seq = running.next(None, 60_000).0.picture.unwrap().seq;
        running.order(key("f24"));
        assert_eq!(running.next(Some(seq), 60_000).0.problem.unwrap(), "no such key");
        running.order(key("a"));
        assert_eq!(running.next(Some(seq), 60_000).0.problem, None);
        running.end();
    }

    #[test]
    fn a_device_that_may_only_watch_moves_nothing() {
        let mut running = start(false);
        running.order(Order::Input { display: None, events: vec![ScreenInput::Text { text: "rm -rf".into() }] });
        running.next(None, 60_000);
        running.end();
        assert!(running.shared.lock().unwrap().acts.is_empty());
    }
}
