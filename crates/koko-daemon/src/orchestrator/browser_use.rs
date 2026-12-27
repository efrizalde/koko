//! Browser use inside a thread: the consent cards its tools raise, the workspace files its pages may
//! use, and what the live view asks for.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Result, anyhow, ensure};
use futures::future::BoxFuture;
use koko_protocol::methods::{BrowserCommand, BrowserFrameResult};
use koko_protocol::{ApprovalDecision, Thread, ThreadId, TurnId};
use serde_json::{Value, json};

use super::{DaemonAnswer, LiveSession, Orchestrator};
use crate::browser_use::{APPROVAL_TOOL, Ask, BrowserUse, CallContext, ConsentGate, ConsentRequest, LOCAL_SITE, Workspace};
use crate::computer::ConsentAnswer;

/// Browser-use consent for one tool call, bound to its owning turn.
struct BrowserConsent<'a> {
    orchestrator: &'a Orchestrator,
    thread_id: ThreadId,
    turn_id: TurnId,
    live: Arc<LiveSession>,
}

impl ConsentGate for BrowserConsent<'_> {
    fn ask(&self, request: ConsentRequest) -> BoxFuture<'_, Result<ConsentAnswer>> {
        Box::pin(self.orchestrator.ask_browser_consent(self.thread_id, self.turn_id, &self.live, request))
    }

    fn cancelled(&self) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            self.live.is_released() || self.live.turn.lock().await.as_ref().is_none_or(|turn| turn.id != self.turn_id || turn.completed)
        })
    }
}

struct ThreadFiles<'a> {
    orchestrator: &'a Orchestrator,
    thread: &'a Thread,
}

impl Workspace for ThreadFiles<'_> {
    fn page(&self, path: &str) -> Result<String> {
        let inner = &self.orchestrator.inner;
        let base = inner
            .native_tools
            .as_ref()
            .and_then(|tools| tools.origin())
            .ok_or_else(|| anyhow!("Koko is still starting. Try again in a moment."))?;
        let roots = crate::previews::thread_roots(&inner.store, self.thread);
        let policy = crate::previews::GrantPolicy::new(&inner.paths.root);
        // A bare name is a path here, never an address.
        let target = if path.starts_with(['/', '~', '.']) || std::path::Path::new(path).is_absolute() {
            path.to_owned()
        } else {
            format!("./{path}")
        };
        let resolved = crate::previews::resolve(&target, &roots, &inner.settings.get().preview_allowed_folders, false, &policy)
            .map_err(|error| anyhow!("{}", error.message))?;
        let plan = resolved.file.ok_or_else(|| anyhow!("{path} is outside this workspace. Open a page inside it."))?;
        let ticket = inner.previews.mint(crate::previews::tickets::TicketKind::Files { root: plan.root }, self.thread.id, None);
        Ok(format!("{base}{}", crate::previews::file_path_for(&ticket, &plan.rel)))
    }

    fn file(&self, path: &str) -> Result<PathBuf> {
        let roots = crate::previews::thread_roots(&self.orchestrator.inner.store, self.thread);
        let file = roots.cwd.join(path).canonicalize().map_err(|_| anyhow!("There is no file {path} in the workspace."))?;
        ensure!(file.is_file(), "{path} is not a file.");
        let root = [Some(roots.cwd), roots.project]
            .into_iter()
            .flatten()
            .filter_map(|root| root.canonicalize().ok())
            .find(|root| file.starts_with(root));
        let root = root.ok_or_else(|| anyhow!("{path} is outside this workspace, so it cannot be uploaded."))?;
        let parts: Vec<&str> = file.strip_prefix(&root)?.components().filter_map(|part| part.as_os_str().to_str()).collect();
        // The files agents may not read through Koko are not theirs to give away either.
        if let Some(reason) = crate::files::refusal(&parts) {
            return Err(anyhow!("{path} cannot be uploaded: {reason}"));
        }
        Ok(file)
    }
}

/// The card's sentence, as every client and notification shows it.
fn summary(request: &ConsentRequest) -> String {
    let site = &request.site;
    let local = site == LOCAL_SITE;
    match request.ask {
        Ask::Site if local => "Let this chat open pages on this computer".into(),
        Ask::Site if request.on_network => format!("Let this chat open {site} on your network"),
        Ask::Site => format!("Let this chat open {site}"),
        Ask::Act | Ask::Upload if local => request.action.clone(),
        Ask::Act => format!("{} on {site}", request.action),
        Ask::Upload => format!("{} to {site}", request.action),
        Ask::HandOver => format!("Your turn in the browser: {}", request.action),
    }
}

const HAND_OVER_KEY: &str = "browser-hand-over:";

impl Orchestrator {
    pub(crate) fn browser(&self) -> &BrowserUse {
        &self.inner.browser
    }

    #[allow(clippy::too_many_arguments, reason = "one call site passes the running tool call as it stands")]
    pub(super) async fn execute_browser_tool(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        session_instance_id: uuid::Uuid,
        live: &Arc<LiveSession>,
        name: &str,
        arguments: Value,
    ) -> Result<Value> {
        let consent = BrowserConsent { orchestrator: self, thread_id: thread.id, turn_id, live: live.clone() };
        let ctx = CallContext {
            thread_id: thread.id,
            permission_mode: thread.permission_mode,
            session_instance_id,
            turn_id,
            consent: &consent,
            workspace: &ThreadFiles { orchestrator: self, thread },
            ready_elsewhere: self.browser_machines(thread),
        };
        self.inner.browser.execute(ctx, name, arguments).await
    }

    /// Ask the user, through a normal approval card. A retry of the same call in the same turn reuses the card and its answer.
    pub(super) async fn ask_browser_consent(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        request: ConsentRequest,
    ) -> Result<ConsentAnswer> {
        let ask = match request.ask {
            Ask::Site => "site",
            Ask::Act => "act",
            Ask::Upload => "upload",
            Ask::HandOver => "hand_over",
        };
        let input = json!({ "ask": ask, "site": request.site, "on_network": request.on_network, "action": request.action });
        let key = if request.ask == Ask::HandOver { format!("{HAND_OVER_KEY}{}", request.key) } else { format!("browser:{}", request.key) };
        let summary = summary(&request);
        let (_, answer) = self.ask_daemon_approval(thread_id, turn_id, live, key, APPROVAL_TOOL, input, summary, None).await?;
        Ok(match answer {
            DaemonAnswer::Decided(ApprovalDecision::AllowAlways) => ConsentAnswer::Session,
            DaemonAnswer::Decided(ApprovalDecision::Submit { response })
                if response.get("scope").and_then(Value::as_str) == Some("always") =>
            {
                ConsentAnswer::Always
            }
            DaemonAnswer::Decided(ApprovalDecision::Deny { reason }) => match koko_drivers::approval_end_message(reason.as_deref()) {
                Some(message) => ConsentAnswer::Ended(message.into()),
                None => ConsentAnswer::Denied(reason),
            },
            DaemonAnswer::Decided(_) => ConsentAnswer::Turn,
            DaemonAnswer::TurnEnded => {
                ConsentAnswer::Ended(koko_drivers::approval_end_message(Some("turn ended")).unwrap_or("The turn ended.").into())
            }
            DaemonAnswer::Pending => ConsentAnswer::Pending,
        })
    }

    /// What a person does from the live view. Taking control there answers a card that asks for it, and stopping declines it.
    pub(crate) async fn browser_command(&self, thread_id: ThreadId, command: BrowserCommand) -> Result<BrowserFrameResult> {
        let decision = match command {
            BrowserCommand::Take => Some(ApprovalDecision::AllowOnce),
            BrowserCommand::Stop | BrowserCommand::Close => Some(ApprovalDecision::Deny { reason: None }),
            _ => None,
        };
        let result = self.inner.browser.command(thread_id, command).await?;
        if let Some(decision) = decision {
            self.settle_hand_over(thread_id, decision).await?;
        }
        Ok(result)
    }

    pub(super) async fn settle_hand_over(&self, thread_id: ThreadId, decision: ApprovalDecision) -> Result<()> {
        let Some(live) = self.inner.sessions.lock().await.get(&thread_id).cloned() else { return Ok(()) };
        let open = live
            .daemon_approvals
            .lock()
            .await
            .iter()
            .find(|(_, entry)| entry.key.starts_with(HAND_OVER_KEY) && entry.decision.borrow().is_none())
            .map(|(id, entry)| (*id, entry.turn_id));
        if let Some((card, turn_id)) = open {
            self.finish_daemon_card(thread_id, turn_id, &live, card, decision).await?;
        }
        Ok(())
    }

    /// Names of the other machines where browser use is ready.
    fn browser_machines(&self, thread: &Thread) -> Vec<String> {
        self.machines_with(thread, koko_protocol::features::BROWSER_USE_V1)
    }

    /// The browser tools belong in this thread's sessions: this machine's are offerable, or a machine of the network
    /// has them ready and this thread may reach it.
    pub(super) fn browser_available(&self, thread: &Thread) -> bool {
        self.inner.browser.locally_offerable() || !self.browser_machines(thread).is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cards_say_what_is_asked() {
        let ask = |ask: Ask, site: &str, on_network: bool, action: &str| {
            summary(&ConsentRequest { ask, site: site.into(), on_network, action: action.into(), key: String::new() })
        };
        assert_eq!(ask(Ask::Site, "example.com", false, "Open x"), "Let this chat open example.com");
        assert_eq!(ask(Ask::Site, LOCAL_SITE, false, "Open x"), "Let this chat open pages on this computer");
        assert_eq!(ask(Ask::Site, "nas.local", true, "Open x"), "Let this chat open nas.local on your network");
        assert_eq!(ask(Ask::Act, "example.com", false, "Press “Send”"), "Press “Send” on example.com");
        assert_eq!(ask(Ask::Upload, "example.com", false, "Upload a.txt"), "Upload a.txt to example.com");
        assert_eq!(ask(Ask::HandOver, "example.com", false, "Sign in"), "Your turn in the browser: Sign in");
    }
}
