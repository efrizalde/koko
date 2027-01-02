//! The screen helper process ([`koko_screen`]) as the daemon holds it: orders in, pictures out, gone when dropped.

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use koko_protocol::process::NoWindow as _;
use koko_screen::wire::{Frame, News, Order, lengths};
use koko_screen::{ASK, CHECK, HELPER_ARGUMENT, Readiness};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{oneshot, watch};

/// How long the helper may take to put up its notice.
const READY: Duration = Duration::from_secs(10);
/// How long it may leave an order unread.
const TAKEN: Duration = Duration::from_secs(3);
/// How long it may take to leave by itself once its stdin closes.
const LEAVES: Duration = Duration::from_secs(2);
/// Frames asked for at once: two under way, and one more when a view is opened again.
const MAX_WAITING: usize = 4;

/// Why there is no helper any more.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Gone {
    /// Someone pressed Stop on the notice.
    Stopped,
    Failed(String),
}

/// Those waiting for a picture, in the order they asked.
type Queue = VecDeque<oneshot::Sender<(Frame, Vec<u8>)>>;
type Waiting = Arc<Mutex<Queue>>;
pub(super) type Launch = Pin<Box<dyn Future<Output = Result<Helper>> + Send>>;
/// Starts a helper for the named device, which may use the mouse and keyboard or only watch.
pub(super) type Launcher = Arc<dyn Fn(String, bool) -> Launch + Send + Sync>;

pub(super) struct Helper {
    orders: tokio::sync::Mutex<Option<Box<dyn AsyncWrite + Send + Unpin>>>,
    waiting: Waiting,
    gone: watch::Receiver<Option<Gone>>,
}

fn open(waiting: &Waiting) -> MutexGuard<'_, Queue> {
    waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Helper {
    /// The real one: this program again, with another first argument.
    pub(super) async fn start(name: String, control: bool) -> Result<Self> {
        let mut command = command(None)?;
        command.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).kill_on_drop(true);
        let mut child = command.spawn().context("start the screen helper")?;
        let (orders, answers) = (child.stdin.take(), child.stdout.take());
        let (Some(orders), Some(answers)) = (orders, answers) else { bail!("the screen helper has no pipes") };
        let helper = Self::over(orders, answers, name, control).await?;
        let mut gone = helper.gone.clone();
        tokio::spawn(async move {
            // Ends too when `helper` is dropped: its stdin closes, it leaves, and its stdout with it.
            let _ = gone.wait_for(Option::is_some).await;
            if tokio::time::timeout(LEAVES, child.wait()).await.is_err() {
                let _ = child.kill().await;
            }
        });
        Ok(helper)
    }

    /// Say hello over these pipes, and wait until the notice is up.
    pub(super) async fn over(
        orders: impl AsyncWrite + Send + Unpin + 'static,
        answers: impl AsyncRead + Send + Unpin + 'static,
        name: String,
        control: bool,
    ) -> Result<Self> {
        let waiting = Waiting::default();
        let (sender, gone) = watch::channel(None);
        let (ready, is_ready) = oneshot::channel();
        tokio::spawn(listen(answers, waiting.clone(), ready, sender));
        let mut helper = Self { orders: tokio::sync::Mutex::new(Some(Box::new(orders))), waiting, gone };
        helper.order(&Order::Start { name, control }).await?;
        match tokio::time::timeout(READY, is_ready).await {
            Ok(Ok(())) => Ok(helper),
            Ok(Err(_)) => {
                let why = helper.gone.wait_for(Option::is_some).await.ok().and_then(|gone| gone.clone());
                Err(match why {
                    Some(Gone::Failed(message)) => anyhow!(message),
                    _ => anyhow!("the screen helper stopped"),
                })
            }
            Err(_) => bail!("the screen helper did not start in time"),
        }
    }

    async fn order(&self, order: &Order) -> Result<()> {
        let mut line = serde_json::to_vec(order)?;
        line.push(b'\n');
        let mut orders = self.orders.lock().await;
        self.write(&mut orders, &line).await
    }

    async fn write(&self, orders: &mut Option<Box<dyn AsyncWrite + Send + Unpin>>, line: &[u8]) -> Result<()> {
        let open = orders.as_mut().ok_or_else(|| anyhow!("the screen helper is gone"))?;
        let written = tokio::time::timeout(TAKEN, async {
            open.write_all(line).await?;
            open.flush().await
        })
        .await;
        match written {
            Ok(Ok(())) => Ok(()),
            // Half an order may be in the pipe: nothing after it could be read.
            Ok(Err(error)) => {
                *orders = None;
                Err(error).context("the screen helper is gone")
            }
            Err(_) => {
                *orders = None;
                bail!("the screen helper does not answer")
            }
        }
    }

    pub(super) async fn input(&self, display: Option<u32>, events: Vec<koko_protocol::ScreenInput>) -> Result<()> {
        self.order(&Order::Input { display, events }).await
    }

    /// The answer to one `Next`. The helper answers them in the order they were asked.
    pub(super) async fn next(&self, order: Order) -> Result<(Frame, Vec<u8>)> {
        let mut line = serde_json::to_vec(&order)?;
        line.push(b'\n');
        let answer = {
            let mut orders = self.orders.lock().await;
            let (sender, answer) = oneshot::channel();
            {
                let mut waiting = open(&self.waiting);
                if waiting.len() >= MAX_WAITING {
                    bail!("too many pictures asked for at once");
                }
                waiting.push_back(sender);
            }
            self.write(&mut orders, &line).await?;
            answer
        };
        answer.await.context("the screen helper is gone")
    }

    /// Resolves once the helper is gone by itself.
    pub(super) fn gone(&self) -> watch::Receiver<Option<Gone>> {
        self.gone.clone()
    }
}

async fn listen(mut answers: impl AsyncRead + Unpin, waiting: Waiting, ready: oneshot::Sender<()>, gone: watch::Sender<Option<Gone>>) {
    let mut ready = Some(ready);
    let why = loop {
        match hear(&mut answers).await {
            Ok((News::Ready, _)) => {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(());
                }
            }
            Ok((News::Frame(frame), body)) => {
                // Bound first: the lock must not be held while the answer goes out.
                let asked = open(&waiting).pop_front();
                if let Some(asked) = asked {
                    let _ = asked.send((frame, body));
                }
            }
            Ok((News::Stopped, _)) => break Gone::Stopped,
            Ok((News::Failed { message }, _)) => break Gone::Failed(message),
            Err(_) => break Gone::Failed("the screen helper stopped".into()),
        }
    };
    let _ = gone.send(Some(why));
    drop(ready);
    open(&waiting).clear();
}

async fn hear(answers: &mut (impl AsyncRead + Unpin)) -> Result<(News, Vec<u8>)> {
    let mut start = [0; 8];
    answers.read_exact(&mut start).await?;
    let (head, body) = lengths(start)?;
    let (mut head, mut body) = (vec![0; head], vec![0; body]);
    answers.read_exact(&mut head).await?;
    answers.read_exact(&mut body).await?;
    Ok((serde_json::from_slice(&head)?, body))
}

fn command(word: Option<&str>) -> Result<tokio::process::Command> {
    let program = std::env::current_exe().context("find this program")?;
    let mut command = tokio::process::Command::new(program).no_window();
    command.arg(HELPER_ARGUMENT).args(word);
    koko_protocol::process::strip_spawn_env(&mut command);
    command.stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    Ok(command)
}

/// What stands in the way of showing this screen. macOS tells a process of a new permission only when it starts, so
/// there a new one is asked.
pub(super) async fn readiness() -> Result<Readiness> {
    if cfg!(target_os = "macos") { ask_helper(CHECK).await } else { Ok(tokio::task::spawn_blocking(koko_screen::readiness).await?) }
}

/// Start macOS's permission prompts.
pub(super) async fn ask_permission() -> Result<Readiness> {
    if cfg!(target_os = "macos") { ask_helper(ASK).await } else { readiness().await }
}

async fn ask_helper(word: &str) -> Result<Readiness> {
    let mut command = command(Some(word))?;
    command.kill_on_drop(true);
    let output = tokio::time::timeout(READY, command.output()).await.context("the screen helper does not answer")??;
    serde_json::from_slice(&output.stdout).context("read what the screen helper said")
}
