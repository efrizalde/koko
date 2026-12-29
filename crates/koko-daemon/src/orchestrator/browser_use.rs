//! Browser use inside a thread: the consent cards its tools raise, the workspace files its pages may
//! use, and what the live view asks for.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Result, anyhow, ensure};
use futures::future::BoxFuture;
use koko_protocol::methods::{BrowserCommand, BrowserFrameResult};
use koko_protocol::{ApprovalDecision, ApprovalId, PROMPT_REQUEST_TOOL, PromptRequestInput, Thread, ThreadId, TurnId};
use serde_json::{Value, json};

use super::{DaemonAnswer, LiveSession, Orchestrator};
use crate::browser_use::{
    APPROVAL_TOOL, Ask, BrowserUse, CallContext, ConsentGate, ConsentRequest, LOCAL_SITE, PASSWORD_WAIT, SecretAnswer, SecretAsk,
    SecretKind, Workspace,
};
use crate::computer::{CONSENT_WAIT, ConsentAnswer};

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

    fn ask_secret(&self, request: SecretAsk) -> BoxFuture<'_, Result<SecretAnswer>> {
        Box::pin(self.orchestrator.ask_browser_secret(self.thread_id, self.turn_id, &self.live, request))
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
        ensure!(crate::files::refusal(&parts).is_none(), "{path} may hold secrets or repository internals, so agents cannot upload it.");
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

/// Takes a card down when its call ends before it is answered: the user took control, or stopped the browser.
struct OpenCard {
    orchestrator: Orchestrator,
    thread_id: ThreadId,
    turn_id: TurnId,
    live: Arc<LiveSession>,
    card: ApprovalId,
    open: bool,
}

impl OpenCard {
    async fn close(&mut self, reason: Option<&str>) -> Result<bool> {
        self.open = false;
        let decision = ApprovalDecision::Deny { reason: reason.map(str::to_owned) };
        self.orchestrator.finish_daemon_card(self.thread_id, self.turn_id, &self.live, self.card, decision).await
    }
}

impl Drop for OpenCard {
    fn drop(&mut self) {
        if !self.open {
            return;
        }
        let (orchestrator, live) = (self.orchestrator.clone(), self.live.clone());
        let (thread_id, turn_id, card) = (self.thread_id, self.turn_id, self.card);
        tokio::spawn(async move {
            let taken = ApprovalDecision::Deny { reason: None };
            if let Err(error) = orchestrator.finish_daemon_card(thread_id, turn_id, &live, card, taken).await {
                tracing::debug!(%thread_id, %error, "could not take a browser card down");
            }
        });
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
        ensure!(self.pal_allows_browser(thread.id), "The browser is off for this Pal. The user can turn it on in the Pal's settings.");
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
        if request.ask == Ask::HandOver {
            self.ensure_sign_in_allowed(thread_id)?;
        }
        let ask = match request.ask {
            Ask::Site => "site",
            Ask::Act => "act",
            Ask::Upload => "upload",
            Ask::HandOver => "hand_over",
        };
        let input = json!({ "ask": ask, "site": request.site, "on_network": request.on_network, "action": request.action });
        let key = if request.ask == Ask::HandOver { format!("{HAND_OVER_KEY}{}", request.key) } else { format!("browser:{}", request.key) };
        let summary = summary(&request);
        let (card, mut decision) = self.open_daemon_card(thread_id, turn_id, live, key, APPROVAL_TOOL, input, summary, None).await?;
        let mut open = OpenCard { orchestrator: self.clone(), thread_id, turn_id, live: live.clone(), card, open: true };
        let answer = tokio::time::timeout(CONSENT_WAIT, decision.wait_for(Option::is_some)).await;
        // A card nobody answered yet stays for the same call made again.
        open.open = false;
        let answer = match answer {
            Ok(Ok(decision)) => decision.clone().map_or(DaemonAnswer::Pending, DaemonAnswer::Decided),
            Ok(Err(_)) => DaemonAnswer::TurnEnded,
            Err(_) => DaemonAnswer::Pending,
        };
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

    /// The private card for a password or a one-time code of a page: the one sudo and git prompts use. It asks in every
    /// permission mode, nothing answers it but the user, and what they type is stored nowhere.
    pub(super) async fn ask_browser_secret(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        request: SecretAsk,
    ) -> Result<SecretAnswer> {
        self.ensure_sign_in_allowed(thread_id)?;
        let harness = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?.provider.kind.display_name();
        let (purpose, noun) = match request.kind {
            SecretKind::Password => ("web_password", "password"),
            SecretKind::Code => ("web_code", "one-time code"),
        };
        let summary = format!("Type your {noun} for {}", request.host);
        let input = PromptRequestInput {
            purpose: purpose.into(),
            prompt: request.field,
            secret: true,
            confirm: false,
            command: None,
            harness: harness.into(),
            host: Some(request.host),
            key_type: None,
            fingerprint: None,
            embedded_in: request.embedded_in,
            unencrypted: request.unencrypted,
            submits: request.submits,
            attempt: request.attempt,
            wait_seconds: PASSWORD_WAIT.as_secs(),
        };
        // Each ask is its own card: a value is never used twice.
        let key = format!("browser-password:{}", uuid::Uuid::now_v7());
        let (card, mut decision) =
            self.open_daemon_card(thread_id, turn_id, live, key, PROMPT_REQUEST_TOOL, serde_json::to_value(input)?, summary, None).await?;
        let mut open = OpenCard { orchestrator: self.clone(), thread_id, turn_id, live: live.clone(), card, open: true };
        let answer = match tokio::time::timeout(PASSWORD_WAIT, super::request_tools::wait_decision(&mut decision)).await {
            Ok(answer) => answer,
            // An answer given in the same instant stands.
            Err(_) if open.close(Some("timed out")).await? => return Ok(SecretAnswer::TimedOut),
            Err(_) => decision.borrow().clone(),
        };
        open.open = false;
        // The answer leaves the turn's list, and with it the last copy but the one returned here.
        if let Some(entry) = live.daemon_approvals.lock().await.remove(&card) {
            entry.decision.send_replace(None);
        }
        drop(decision);
        Ok(match answer {
            Some(ApprovalDecision::Submit { mut response }) => match response.get_mut("secret").map(Value::take) {
                Some(Value::String(secret)) => SecretAnswer::Typed(secret.into()),
                _ => SecretAnswer::Ended("The answer held no value.".into()),
            },
            Some(ApprovalDecision::Deny { reason }) => match koko_drivers::approval_end_message(reason.as_deref()) {
                Some(message) => SecretAnswer::Ended(message.into()),
                None => SecretAnswer::Declined(reason),
            },
            _ => SecretAnswer::Ended("The turn ended before the user answered.".into()),
        })
    }

    /// Where others can write to the agent, or to the one it works for, nobody signs in: they could then use the user's
    /// accounts.
    pub(super) fn ensure_sign_in_allowed(&self, thread_id: ThreadId) -> Result<()> {
        ensure!(
            !self.above(thread_id, |id| self.pals().others_speak_in(id)),
            "Other people can write in this conversation, so nobody signs in to a site here. Continue without it, or tell the user to ask for this in their own conversation with you."
        );
        Ok(())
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
    /// has them ready and this thread may reach it. A Pal can have them switched off.
    pub(super) fn browser_available(&self, thread: &Thread) -> bool {
        (self.inner.browser.locally_offerable() || !self.browser_machines(thread).is_empty()) && self.pal_allows_browser(thread.id)
    }

    /// A Pal's switch also holds for the agents it starts.
    fn pal_allows_browser(&self, thread_id: ThreadId) -> bool {
        !self.above(thread_id, |id| !self.pals().browser_allowed(id))
    }

    /// Whether something holds for this conversation or for one that it does work for.
    fn above(&self, thread_id: ThreadId, holds: impl Fn(ThreadId) -> bool) -> bool {
        let mut cursor = Some(thread_id);
        for _ in 0..16 {
            let Some(id) = cursor else { return false };
            if holds(id) {
                return true;
            }
            cursor = self.inner.store.thread_get(id).ok().flatten().and_then(|thread| thread.parent_thread_id);
        }
        false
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
