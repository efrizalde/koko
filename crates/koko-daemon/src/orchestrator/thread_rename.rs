//! `koko_thread_rename`: an agent renames its own thread (#416).
//!
//! The local tool takes no thread identifier, so it cannot target another
//! thread: the caller is the thread the live session belongs to. A call
//! forwarded from another machine arrives as that machine's inbound record
//! thread, and there an explicit `thread_id` is required instead; the
//! gateway rules in `network::forward` (operate class, the fence) have
//! already judged the named thread before dispatch reaches here.
//!
//! A title the person set by hand is not silently replaced: the call is
//! refused unless the agent passes `user_requested`, which its description
//! reserves for a rename the user actually asked for.

use anyhow::{Result, anyhow, bail, ensure};
use koko_protocol::{Thread, ThreadId};
use serde::Deserialize;
use serde_json::{Value, json};

use super::Orchestrator;

pub(super) const TOOL: &str = "koko_thread_rename";

/// The longest title an agent may set, in characters: the same cap title
/// generation cleans to.
pub(super) const MAX_TITLE_CHARS: usize = 80;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenameArgs {
    title: String,
    #[serde(default)]
    user_requested: Option<bool>,
    #[serde(default)]
    thread_id: Option<ThreadId>,
}

/// Who set a thread's title through `threads.update`: the person by hand, or
/// the daemon (a regenerated title). Only the former arms the hand-set guard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TitleOrigin {
    ByHand,
    Generated,
}

impl Orchestrator {
    pub(super) fn execute_thread_rename(&self, caller: &Thread, arguments: Value) -> Result<Value> {
        let args: RenameArgs = crate::app_tools::parse(arguments)?;
        let title = validate_title(&args.title)?;
        let target_id = match (caller.inbound.is_some(), args.thread_id) {
            (false, None) => caller.id,
            (false, Some(_)) => bail!(
                "{TOOL} renames your own thread, so it takes no thread_id here. To rename a thread on another machine, pass `machine` with that thread's thread_id."
            ),
            (true, Some(thread_id)) => thread_id,
            (true, None) => bail!("A forwarded {TOOL} call needs thread_id: name the thread on this machine to rename."),
        };
        let mut target = self.inner.store.thread_get(target_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        self.ensure_not_subagent(target_id)?;
        self.ensure_not_inbound(target_id)?;
        if let Some(moved) = &target.moved {
            return Err(anyhow!(super::move_thread::moved_message(moved)));
        }
        let previous_title = target.title.clone();
        if previous_title == title {
            return Ok(json!({
                "thread_id": target_id, "title": title, "previous_title": previous_title, "renamed": false,
            }));
        }
        if self.inner.store.thread_title_set_by_hand(target_id)? && args.user_requested != Some(true) {
            bail!(
                "The user set this thread's title by hand (\"{previous_title}\"), so it was not replaced. Ask them first; when they ask for the new title, pass user_requested: true."
            );
        }
        target.title = title.clone();
        self.update_thread(target)?;
        // The new title is the agent's (at the user's request, when the guard
        // was armed), so a later goal change may rename it again.
        self.inner.store.thread_set_title_by_hand(target_id, false)?;
        Ok(json!({
            "thread_id": target_id, "title": title, "previous_title": previous_title, "renamed": true,
        }))
    }
}

fn validate_title(raw: &str) -> Result<String> {
    let title = raw.trim();
    ensure!(!title.is_empty(), "title must not be empty: pass the new thread title.");
    ensure!(
        title.chars().count() <= MAX_TITLE_CHARS,
        "title must be at most {MAX_TITLE_CHARS} characters: shorten it to the goal, not the detail."
    );
    ensure!(!title.chars().any(char::is_control), "title must be one line of plain text, without control characters.");
    Ok(title.to_string())
}
