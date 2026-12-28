//! The real helper on the real screen of whatever system this runs on. It moves the mouse and types, so it runs only
//! when asked, in a desktop session nobody uses:
//!
//! ```sh
//! KOKO_SCREEN_LIVE=1 cargo test -p koko-screen --test live
//! ```

use std::io::Write;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use koko_protocol::{ScreenButton, ScreenInput, ScreenModifier, ScreenQuality};
use koko_screen::wire::{Frame, News, Order, unpack};

struct Helper {
    child: Child,
    orders: Option<ChildStdin>,
    answers: ChildStdout,
}

impl Helper {
    fn start(control: bool) -> Self {
        let mut child =
            Command::new(env!("CARGO_BIN_EXE_koko-screen")).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().expect("start the helper");
        let (orders, answers) = (child.stdin.take(), child.stdout.take().unwrap());
        let mut helper = Self { child, orders, answers };
        helper.order(&Order::Start { name: "Test phone".into(), control });
        assert_eq!(helper.answer().0, News::Ready);
        helper
    }

    fn order(&mut self, order: &Order) {
        let mut line = serde_json::to_vec(order).unwrap();
        line.push(b'\n');
        self.orders.as_mut().unwrap().write_all(&line).unwrap();
    }

    fn answer(&mut self) -> (News, Vec<u8>) {
        unpack(&mut self.answers).expect("an answer")
    }

    fn frame(&mut self, after: Option<u64>, quality: ScreenQuality, wait_ms: u64) -> (Frame, Vec<u8>) {
        self.order(&Order::Next { after, display: None, width: 1600, height: 1600, quality, wait_ms });
        match self.answer() {
            (News::Frame(frame), body) => (frame, body),
            (other, _) => panic!("expected a frame, got {other:?}"),
        }
    }

    fn input(&mut self, events: Vec<ScreenInput>) {
        self.order(&Order::Input { display: None, events });
    }

    /// Close stdin: the helper leaves by itself.
    fn end(mut self) {
        self.orders = None;
        let began = Instant::now();
        while self.child.try_wait().unwrap().is_none() {
            assert!(began.elapsed() < Duration::from_secs(5), "the helper stayed");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(self.child.wait().unwrap().success());
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

fn asked() -> bool {
    if std::env::var_os("KOKO_SCREEN_LIVE").is_none() {
        eprintln!("skipped: set KOKO_SCREEN_LIVE=1 to use this computer's screen, mouse and keyboard");
        return false;
    }
    let ready = koko_screen::readiness();
    println!("{ready:?}");
    assert_eq!(ready.unsupported, None);
    true
}

#[test]
fn the_screen_is_shown_and_the_pointer_follows() {
    if !asked() {
        return;
    }
    let mut helper = Helper::start(true);
    let began = Instant::now();
    // The pointer and the displays can be known before macOS hands over the first picture.
    let (first, body) = loop {
        let (frame, body) = helper.frame(None, ScreenQuality::Auto, 1_000);
        if frame.picture.is_some() || frame.problem.is_some() || began.elapsed() > Duration::from_secs(10) {
            break (frame, body);
        }
    };
    println!("first picture: {:?}, {} bytes, displays {:?}", began.elapsed(), body.len(), first.displays);
    assert_eq!(first.problem, None);
    let picture = first.picture.expect("a picture");
    assert!(picture.whole && picture.width > 100 && picture.height > 100);
    assert_eq!(picture.tiles.iter().map(|tile| tile.bytes).sum::<usize>(), body.len());
    assert!(body.starts_with(&[0xff, 0xd8]), "tiles are JPEGs");
    let covered: u64 = picture.tiles.iter().map(|tile| u64::from(tile.width) * u64::from(tile.height)).sum();
    assert_eq!(covered, u64::from(picture.width) * u64::from(picture.height), "the tiles make up the whole picture");

    for (x, y) in [(0.25, 0.25), (0.75, 0.6)] {
        helper.input(vec![ScreenInput::Move { x, y }]);
        // The own pointer is no news by itself, so the answer comes with the end of the wait at the latest.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let pointer = helper.frame(Some(picture.seq), ScreenQuality::Auto, 200).0.pointer.expect("a pointer");
            if (pointer.x - x).abs() < 0.02 && (pointer.y - y).abs() < 0.02 {
                break;
            }
            assert!(Instant::now() < deadline, "the pointer is at {pointer:?}, not at {x}, {y}");
        }
    }
    helper.end();
}

#[test]
fn keys_and_clicks_are_taken() {
    if !asked() {
        return;
    }
    let mut helper = Helper::start(true);
    let at = (0.5, 0.05);
    helper.input(vec![
        ScreenInput::Press { x: at.0, y: at.1, button: ScreenButton::Left, count: 1, modifiers: vec![] },
        ScreenInput::Release { x: at.0, y: at.1, button: ScreenButton::Left },
        ScreenInput::Wheel { x: at.0, y: at.1, dx: 0.0, dy: 120.0, modifiers: vec![] },
        ScreenInput::Key { key: "escape".into(), modifiers: vec![] },
        ScreenInput::Key { key: "f5".into(), modifiers: vec![ScreenModifier::Shift] },
        ScreenInput::Text { text: "a É ж 漢 🙂".into() },
    ]);
    let (frame, _) = helper.frame(None, ScreenQuality::Light, 3_000);
    assert_eq!(frame.problem, None);
    helper.end();
}

/// How fast a changing screen can be read and encoded, for the numbers in RESOURCE-BUDGETS.md.
#[test]
fn measures() {
    if !asked() {
        return;
    }
    let mut helper = Helper::start(true);
    let mut seq = helper.frame(None, ScreenQuality::Sharp, 10_000).0.picture.map(|picture| picture.seq);
    let (mut times, mut sizes) = (Vec::new(), Vec::new());
    for _ in 0..40 {
        let began = Instant::now();
        // A number it never sent asks for the whole screen again.
        let (frame, body) = helper.frame(None, ScreenQuality::Auto, 10_000);
        times.push(began.elapsed());
        sizes.push(body.len());
        seq = frame.picture.map(|picture| picture.seq).or(seq);
    }
    times.sort_unstable();
    sizes.sort_unstable();
    println!("whole screen, median {:?}, worst {:?}, {} kB", times[20], times[39], sizes[20] / 1000);
    helper.end();
}
