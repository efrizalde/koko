//! Showing and driving this computer's screen for [remote control](koko_protocol::screen).
//!
//! The work runs in a process of its own (`kokod screen-host`) that lives as long as one connection. That process puts
//! up a notice with a Stop button before it reads a single pixel, and is gone when Stop is pressed, when the daemon
//! closes its stdin or when the daemon dies. The daemon decides who may connect; this crate never does.

mod badge;
mod host;
mod picture;
pub mod wire;

#[cfg(target_os = "linux")]
#[path = "x11.rs"]
mod os;
#[cfg(target_os = "macos")]
#[path = "mac.rs"]
mod os;
#[cfg(windows)]
#[path = "win.rs"]
mod os;

use std::io::{BufRead, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use koko_protocol::methods::ComputerPermission;

use wire::{News, Order, pack};

/// The daemon's hidden argument that starts the helper.
pub const HELPER_ARGUMENT: &str = "screen-host";

/// After [`HELPER_ARGUMENT`]: print [`Readiness`] as JSON. A process learns of a new macOS permission only when it starts.
pub const CHECK: &str = "check";
/// After [`HELPER_ARGUMENT`]: start the system's permission prompts, then print [`Readiness`].
pub const ASK: &str = "ask";

/// Longest a pressed Stop waits for the work to leave by itself.
const STOP_AT_MOST: Duration = Duration::from_millis(600);

/// Whether this computer's screen can be shown, and what is missing.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Readiness {
    /// Why it never works here, in one sentence.
    pub unsupported: Option<String>,
    pub screen_recording: ComputerPermission,
    pub accessibility: ComputerPermission,
}

/// What stands in the way of showing this computer's screen. Quick, and never prompts.
pub fn readiness() -> Readiness {
    os::readiness()
}

/// Says one thing at a time on stdout, from whichever thread.
#[derive(Clone)]
pub(crate) struct Voice(Arc<std::sync::Mutex<std::io::Stdout>>);

impl Voice {
    pub(crate) fn say(&self, news: &News, body: &[u8]) -> Result<()> {
        let bytes = pack(news, body)?;
        let mut out = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        out.write_all(&bytes)?;
        out.flush().context("the daemon is gone")
    }
}

/// The notice's Stop button.
#[derive(Clone)]
pub(crate) struct Stop {
    pressed: Arc<AtomicBool>,
    wake: Sender<Option<Order>>,
    voice: Voice,
}

impl Stop {
    /// Nothing more is shown or done from here on, whatever orders still wait, and the process ends.
    pub(crate) fn press(&self) {
        if self.pressed.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.wake.send(None);
        let voice = self.voice.clone();
        // The work lets go of held buttons and leaves at once, unless the system holds it up.
        std::thread::spawn(move || {
            std::thread::sleep(STOP_AT_MOST);
            let _ = voice.say(&News::Stopped, &[]);
            std::process::exit(0)
        });
    }
}

/// The helper process, with what follows [`HELPER_ARGUMENT`]. Returns its exit code.
pub fn run_helper(argument: Option<&str>) -> i32 {
    match argument {
        None => {}
        Some(word @ (CHECK | ASK)) => {
            if word == ASK {
                os::ask_permission();
            }
            let told = serde_json::to_string(&readiness()).map_err(anyhow::Error::from);
            return match told.and_then(|told| Ok(writeln!(std::io::stdout(), "{told}")?)) {
                Ok(()) => 0,
                Err(_) => 1,
            };
        }
        Some(_) => return 2,
    }
    let voice = Voice(Arc::new(std::sync::Mutex::new(std::io::stdout())));
    match help(&voice) {
        Ok(()) => 0,
        Err(error) => {
            let _ = voice.say(&News::Failed { message: format!("{error:#}") }, &[]);
            1
        }
    }
}

fn help(voice: &Voice) -> Result<()> {
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).context("read the first order")?;
    let Order::Start { name, control } = serde_json::from_str(&line).context("read the first order")? else {
        bail!("the first order is not a start");
    };
    let (sender, orders) = channel();
    let stop = Stop { pressed: Arc::default(), wake: sender.clone(), voice: voice.clone() };
    let work = Work { control, orders, stopped: stop.pressed.clone(), voice: voice.clone() };
    // The notice first: no notice, no pictures. Windows and macOS want their windows on the main thread, so the work
    // moves to another one.
    os::with_notice(&name, control, stop, move || {
        listen(sender);
        work.start()
    })
}

/// Read orders until stdin closes.
fn listen(sender: Sender<Option<Order>>) {
    std::thread::spawn(move || {
        // Ends with stdin, and the work with it: the sender in `Stop` alone would keep it waiting.
        let sender = Closing(sender);
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            match serde_json::from_str(&line) {
                Ok(order) => {
                    if sender.0.send(Some(order)).is_err() {
                        break;
                    }
                }
                // Never print what it was: an order can hold what someone typed.
                Err(error) => eprintln!("an order that cannot be read, column {}", error.column()),
            }
        }
    });
}

struct Closing(Sender<Option<Order>>);

impl Drop for Closing {
    fn drop(&mut self) {
        let _ = self.0.send(None);
    }
}

struct Work {
    control: bool,
    orders: Receiver<Option<Order>>,
    stopped: Arc<AtomicBool>,
    voice: Voice,
}

impl Work {
    /// Do the work on its own thread; the process ends with it.
    fn start(self) {
        std::thread::spawn(move || {
            let done = os::open(self.control).and_then(|screen| {
                self.voice.say(&News::Ready, &[])?;
                host::Host::new(screen, self.control, self.stopped.clone()).run(&self.orders, |news, body| self.voice.say(&news, &body))
            });
            let code = match done {
                _ if self.stopped.load(Ordering::SeqCst) => {
                    let _ = self.voice.say(&News::Stopped, &[]);
                    0
                }
                Ok(()) => 0,
                Err(error) => {
                    let _ = self.voice.say(&News::Failed { message: format!("{error:#}") }, &[]);
                    1
                }
            };
            std::process::exit(code)
        });
    }
}
