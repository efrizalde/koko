//! Actionable errors: what a failure means for the person using Koko, as the `Problem` an RPC
//! error carries in `data.problem`.
//!
//! `problem_from` reads typed errors first (a program that could not start, a harness that isn't
//! installed, a machine that is offline, a store conflict, a refused file) and falls back to
//! `internal` with the whole error chain as the detail. Clients write the words from `kind` and
//! `subject`; the daemon's `title`/`hint` are only their fallback.

use koko_drivers::{DriverError, failure};
use koko_protocol::ProviderKind;
use koko_protocol::process::SpawnError;
use koko_protocol::rpc::{Problem, ProblemAction, ProblemKind, RpcError, codes};
use std::io::ErrorKind;

use crate::orchestrator::remote_delegation::CallFailure;

/// The `Problem` for `error`: its typed meaning when Koko knows one, else `internal`.
pub(crate) fn problem_from(error: &anyhow::Error) -> Problem {
    typed(error).unwrap_or_else(|| Problem::new(ProblemKind::Internal, detail(error)))
}

/// The full error chain ("run git: program not found"), never just the outermost context.
pub(crate) fn detail(error: &anyhow::Error) -> String {
    format!("{error:#}")
}

/// An RPC error with `code`, the error chain as its message (or plain words for a missing
/// program or a refused branch switch) and `problem_from` as its `data.problem`.
pub(crate) fn rpc_error(code: i32, error: &anyhow::Error) -> RpcError {
    let problem = problem_from(error);
    let message = match (problem.kind, problem.subject.as_deref()) {
        (ProblemKind::ToolMissing, Some(tool)) => format!("{} ({})", tool_missing_sentence(tool), detail(error)),
        // Clients show a message only when it reads as a sentence; git's words stay in the detail.
        (_, Some(crate::orchestrator::branch_switch::BRANCH_SWITCH_SUBJECT)) => problem.hint.clone().unwrap_or_else(|| detail(error)),
        _ => detail(error),
    };
    RpcError::new(code, message).with_problem(&problem)
}

pub(crate) fn internal_rpc(error: impl std::fmt::Display + 'static) -> RpcError {
    if let Some(error) = (&error as &dyn std::any::Any).downcast_ref::<anyhow::Error>() {
        return rpc_error(codes::INTERNAL_ERROR, error);
    }
    let detail = format!("{error:#}");
    RpcError::new(codes::INTERNAL_ERROR, detail.clone()).with_problem(&Problem::new(ProblemKind::Internal, detail))
}

/// What a failure that stopped a turn of a `kind` thread means: a harness error that says so, else the
/// typed cause `typed` knows, else the harness's own words classified. `None` when Koko can't tell, and
/// the turn then shows the text alone.
pub(crate) fn turn_problem(kind: ProviderKind, error: &anyhow::Error) -> Option<Problem> {
    let driver =
        error.chain().find_map(|cause| cause.downcast_ref::<DriverError>().and_then(|driver| failure::classify_error(kind, driver)));
    driver
        .or_else(|| typed(error).filter(|problem| problem.kind != ProblemKind::Internal))
        .or_else(|| failure::classify(kind, &detail(error)))
}

/// The same for a `DriverError` that rejected a message: its text (with the whole cause chain) and meaning.
pub(crate) fn driver_failure(kind: ProviderKind, error: &DriverError) -> (String, Option<Problem>) {
    let text = match error {
        DriverError::Other(inner) => detail(inner),
        other => other.to_string(),
    };
    let problem = failure::classify_error(kind, error).or_else(|| failure::classify(kind, &text));
    (text, problem)
}

/// The meaning of `error` when one of its causes says it, or `None`.
pub(crate) fn typed(error: &anyhow::Error) -> Option<Problem> {
    let detail = detail(error);
    for cause in error.chain() {
        if let Some(not_found) = cause.downcast_ref::<crate::github::GhNotFound>() {
            return Some(crate::github::gh_problem_with_account(crate::github::GhErrorKind::NotFound, detail, not_found.account()));
        }
        if let Some(spawn) = cause.downcast_ref::<SpawnError>() {
            return Some(from_spawn(spawn, detail));
        }
        if let Some(problem) = cause.downcast_ref::<DriverError>().and_then(|driver| from_driver(driver, &detail)) {
            return Some(problem);
        }
        if let Some(refusal) = cause.downcast_ref::<crate::network::broker::BorrowRefusal>() {
            return Some((*refusal.problem).clone());
        }
        if let Some(call) = cause.downcast_ref::<CallFailure>() {
            return from_call(call, detail);
        }
        if let Some(problem) = from_store(cause, &detail) {
            return Some(problem);
        }
        if let Some(missing) = cause.downcast_ref::<crate::orchestrator::MissingAttachment>() {
            return Some(missing_attachment(&missing.name, detail));
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::image_capability::ImageInputRefused>() {
            return Some(
                Problem::new(ProblemKind::InvalidInput, detail)
                    .with_subject(crate::orchestrator::image_capability::MODEL_IMAGE_INPUT_SUBJECT)
                    .with_copy(format!("{} can't see images", refused.model), refused.reason())
                    .with_action(ProblemAction::retry("Try again")),
            );
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::audio_capability::AudioInputRefused>() {
            return Some(
                Problem::new(ProblemKind::InvalidInput, detail)
                    .with_subject(crate::orchestrator::audio_capability::MODEL_AUDIO_INPUT_SUBJECT)
                    .with_copy(format!("{} can't hear audio", refused.model), refused.reason())
                    .with_action(ProblemAction::retry("Try again")),
            );
        }
        if let Some(failed) = cause.downcast_ref::<crate::orchestrator::branch_switch::BranchSwitchFailed>() {
            return Some(
                Problem::new(ProblemKind::Conflict, detail)
                    .with_subject(crate::orchestrator::branch_switch::BRANCH_SWITCH_SUBJECT)
                    .with_copy("Couldn't switch branches", failed.to_string()),
            );
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::ClearRefused>() {
            return Some(refused.0.clone());
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::PickerRefused>() {
            return Some(refused.0.clone());
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::subagents::SubagentThreadRefused>() {
            let parent = match (&refused.parent_title, refused.parent_thread_id) {
                (Some(parent_title), Some(parent_id)) => format!("its parent thread \"{parent_title}\" ({parent_id})"),
                (None, Some(parent_id)) => format!("its parent thread ({parent_id})"),
                _ => "its parent thread".to_string(),
            };
            return Some(
                Problem::new(ProblemKind::InvalidInput, detail)
                    .with_subject(crate::orchestrator::subagents::SUBAGENT_THREAD_SUBJECT)
                    .with_copy(
                        "This thread is read-only",
                        format!(
                            "\"{}\" only records a provider subagent's work and cannot receive messages. Send to {parent} instead.",
                            refused.title
                        ),
                    ),
            );
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::inbound::RecordThreadRefused>() {
            return Some(
                Problem::new(ProblemKind::InvalidInput, detail)
                    .with_subject(crate::orchestrator::inbound::RECORD_THREAD_SUBJECT)
                    .with_copy(
                        "This thread only records calls from another machine",
                        format!(
                            "\"{}\" has no agent to message or change. Open the thread that called to send or change anything.",
                            refused.title
                        ),
                    ),
            );
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::AgentUpdateRefused>() {
            return Some(
                Problem::new(ProblemKind::Conflict, detail)
                    .with_subject(refused.subject())
                    .with_copy(refused.title(), refused.hint())
                    .with_action(ProblemAction::retry("Try again")),
            );
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::QueueMoveRefused>() {
            use crate::orchestrator::QueueMoveRefused;
            let (subject, title, hint) = match refused {
                QueueMoveRefused::Gone => (
                    crate::orchestrator::QUEUE_ANCHOR_GONE_SUBJECT,
                    "That follow-up is no longer queued",
                    "It already started or was removed. The queue below is current; move from there.",
                ),
                QueueMoveRefused::Stale => (
                    crate::orchestrator::QUEUE_ANCHOR_STALE_SUBJECT,
                    "The queue changed while moving",
                    "Another change landed first. The queue below is current; move from there.",
                ),
                QueueMoveRefused::Boundary => (
                    crate::orchestrator::QUEUE_BOUNDARY_SUBJECT,
                    "The next follow-up is already sending",
                    "It crossed into its turn before the move landed. The queue below is current; move from there.",
                ),
                QueueMoveRefused::Editing => (
                    crate::orchestrator::QUEUE_EDITING_SUBJECT,
                    "That follow-up is being edited",
                    "Finish or cancel the edit, then move it. The queue below is current.",
                ),
            };
            return Some(Problem::new(ProblemKind::Conflict, detail).with_subject(subject).with_copy(title, hint));
        }
        if cause.is::<crate::orchestrator::SteerTurnEnded>() {
            // Not retryable as the same call: the client queues the message
            // behind its follow-ups instead, keeping its sent order.
            let mut problem =
                Problem::new(ProblemKind::Conflict, detail).with_subject(crate::orchestrator::STEER_TURN_ENDED_SUBJECT).with_copy(
                    "That turn already ended",
                    "Your message was not steered into it. It can wait in line behind your queued follow-ups instead.",
                );
            problem.retryable = false;
            return Some(problem);
        }
        if cause.is::<crate::orchestrator::ArchiveNewActivity>() {
            // Not retryable as the same call: it names the stale row's
            // sequence. The client refreshes its list, marks the thread
            // unread, and the person archives again only after seeing it.
            let mut problem =
                Problem::new(ProblemKind::Conflict, detail).with_subject(crate::orchestrator::ARCHIVE_NEW_ACTIVITY_SUBJECT).with_copy(
                    "This thread has new activity",
                    "It was not archived. The list is current now; open the thread to see what arrived.",
                );
            problem.retryable = false;
            return Some(problem);
        }
        if let Some(refused) = cause.downcast_ref::<crate::orchestrator::QueueMergeRefused>() {
            use crate::orchestrator::QueueMergeRefused;
            let (subject, title, hint) = match refused {
                QueueMergeRefused::Gone => (
                    crate::orchestrator::QUEUE_MERGE_GONE_SUBJECT,
                    "That follow-up is no longer queued",
                    "It already started or was removed. The queue below is current; merge from there.",
                ),
                QueueMergeRefused::Stale => (
                    crate::orchestrator::QUEUE_MERGE_STALE_SUBJECT,
                    "The queue changed while merging",
                    "Another change landed first. The queue below is current; merge from there.",
                ),
                QueueMergeRefused::Boundary => (
                    crate::orchestrator::QUEUE_MERGE_BOUNDARY_SUBJECT,
                    "The next follow-up is already sending",
                    "It crossed into its turn before the merge landed. The queue below is current; merge from there.",
                ),
                QueueMergeRefused::Editing => (
                    crate::orchestrator::QUEUE_MERGE_EDITING_SUBJECT,
                    "That follow-up is being edited",
                    "Finish or cancel the edit, then merge. The queue below is current.",
                ),
                QueueMergeRefused::Incompatible => (
                    crate::orchestrator::QUEUE_MERGE_INCOMPATIBLE_SUBJECT,
                    "These follow-ups cannot merge",
                    "They send from different sources or with different settings. Send them as two messages, or edit one into the other.",
                ),
            };
            return Some(Problem::new(ProblemKind::Conflict, detail).with_subject(subject).with_copy(title, hint));
        }
        if cause.is::<crate::files::WriteConflict>() {
            return Some(Problem::new(ProblemKind::Conflict, detail));
        }
        if let Some(stuck) = cause.downcast_ref::<crate::read_gate::FileNotResponding>() {
            return Some(not_responding(&stuck.name, detail));
        }
        if let Some(problem) = cause.downcast_ref::<std::io::Error>().and_then(|io| from_io(io, &detail)) {
            return Some(problem);
        }
    }
    // `gh`'s own stderr is text; its sign-in failure is the one worth a button.
    // A rate limit first: its text can mention the sign-in command, and
    // signing in again does not lift it. GitHub context only, so a provider
    // rate limit in a turn failure is never read as GitHub's.
    let lower = detail.to_ascii_lowercase();
    if (lower.contains("github") || lower.contains("gh ")) && crate::github::is_gh_rate_limit(&lower) {
        return Some(crate::github::gh_problem(crate::github::GhErrorKind::RateLimited, detail));
    }
    if lower.contains("gh auth login") || lower.contains("not logged in to any github hosts") {
        return Some(crate::github::gh_problem(crate::github::GhErrorKind::GhAuth, detail));
    }
    None
}

fn from_spawn(spawn: &SpawnError, detail: String) -> Problem {
    let tool = spawn.tool();
    match spawn.kind() {
        ErrorKind::NotFound if tool == "gh" => crate::github::gh_problem(crate::github::GhErrorKind::GhMissing, detail),
        ErrorKind::NotFound => tool_missing(&tool, detail),
        ErrorKind::PermissionDenied => Problem::new(ProblemKind::Permission, detail).with_subject(tool.clone()).with_copy(
            format!("{} isn't allowed to run", tool_label(&tool)),
            "This computer blocked Koko from starting it. Check its permissions, then try again.",
        ),
        _ => Problem::new(ProblemKind::Internal, detail).with_subject(tool),
    }
}

fn from_driver(error: &DriverError, detail: &str) -> Option<Problem> {
    match error {
        // `BinaryNotFound` carries a binary name, a path, or (for Cursor's runtime) a whole sentence.
        DriverError::BinaryNotFound(name) if is_program_name(name) => {
            Some(tool_missing(&koko_protocol::process::tool_name(name), detail.to_string()))
        }
        DriverError::BinaryNotFound(_) => Some(Problem::new(ProblemKind::ToolMissing, detail)),
        DriverError::VersionTooOld { .. } => Some(
            Problem::new(ProblemKind::UpdateNeeded, detail)
                .with_copy("Update this agent", "Its installed version is older than Koko needs. Update it, then try again."),
        ),
        DriverError::Io(io) => from_io(io, detail),
        DriverError::Problem { problem, .. } => Some((**problem).clone()),
        _ => None,
    }
}

/// What clients key the missing-attachment copy on (`packages/koko-client/src/problems.ts`).
pub(crate) const ATTACHMENT_SUBJECT: &str = "attachment";

/// A send names an upload this machine doesn't have. The client adds where ("… to fedora").
fn missing_attachment(name: &str, detail: String) -> Problem {
    Problem::new(ProblemKind::NotFound, detail)
        .with_subject(ATTACHMENT_SUBJECT)
        .with_copy(format!("{name} didn't upload"), "Its upload expired or never reached this machine. Attach it again.")
}

/// A workspace file did not answer within the read deadline: it may sit on a stalled mount or
/// still be downloading. The headline names the file; trying again is the fix.
fn not_responding(name: &str, detail: String) -> Problem {
    Problem::new(ProblemKind::Internal, detail)
        .with_subject(crate::read_gate::NOT_RESPONDING_SUBJECT)
        .with_copy(format!("{name} isn't responding"), "It may be on a stalled mount or still downloading. Try again in a moment.")
        .with_action(ProblemAction::retry("Try again"))
}

/// Another machine of the network can't be reached. `machine` is its name, which clients show.
pub(crate) fn machine_offline(machine: &str, detail: impl Into<String>) -> Problem {
    offline(detail).with_subject(machine)
}

fn offline(detail: impl Into<String>) -> Problem {
    Problem::new(ProblemKind::Offline, detail)
        .with_action(ProblemAction::retry("Try again"))
        .with_secondary(ProblemAction::new("open_machines", "Machine settings"))
}

fn from_call(failure: &CallFailure, detail: String) -> Option<Problem> {
    match failure {
        CallFailure::Offline(_) | CallFailure::Gone(_) => Some(offline(detail)),
        // The other machine's own problem, when it sent one.
        CallFailure::Remote(remote) => remote.problem(),
    }
}

fn from_store(cause: &(dyn std::error::Error + 'static), detail: &str) -> Option<Problem> {
    use koko_store::{NoteError, TaskError};
    let kind = match (cause.downcast_ref::<NoteError>(), cause.downcast_ref::<TaskError>()) {
        (Some(NoteError::Conflict), _) | (_, Some(TaskError::Conflict)) => ProblemKind::Conflict,
        (Some(NoteError::NotFound(_)), _) | (_, Some(TaskError::NotFound(_))) => ProblemKind::NotFound,
        (Some(NoteError::Deleted | NoteError::Invalid(_)), _) | (_, Some(TaskError::Invalid(_))) => ProblemKind::InvalidInput,
        _ => return None,
    };
    Some(Problem::new(kind, detail))
}

fn from_io(error: &std::io::Error, detail: &str) -> Option<Problem> {
    match error.kind() {
        ErrorKind::PermissionDenied => Some(Problem::new(ProblemKind::Permission, detail).with_copy(
            "Koko isn't allowed to do this",
            "This computer refused access. Check the file or folder's permissions, then try again.",
        )),
        ErrorKind::NotFound => Some(Problem::new(ProblemKind::NotFound, detail)),
        _ => None,
    }
}

/// `tool` isn't installed or can't be found: install it, then check again.
fn tool_missing(tool: &str, detail: String) -> Problem {
    let label = tool_label(tool);
    Problem::new(ProblemKind::ToolMissing, detail)
        .with_subject(tool)
        .with_copy(format!("Install {label}"), tool_missing_sentence(tool))
        .with_action(ProblemAction::new("install_tool", format!("Install {label}")).with_params(serde_json::json!({ "tool": tool })))
        .with_secondary(ProblemAction::retry("Check again"))
}

fn tool_missing_sentence(tool: &str) -> String {
    format!("{} isn't installed on this computer, or Koko can't find it. Install it, then try again.", tool_label(tool))
}

/// How people name `tool`.
fn tool_label(tool: &str) -> String {
    match tool {
        "gh" => "GitHub CLI".into(),
        "git" => "Git".into(),
        "tailscale" => "Tailscale".into(),
        "node" | "npm" | "npx" => "Node.js".into(),
        "claude" => "Claude Code".into(),
        "codex" => "Codex".into(),
        "opencode" => "OpenCode".into(),
        "cursor-agent" | "cursor" => "Cursor".into(),
        "agy" | "antigravity" => "Antigravity".into(),
        "grok" => "Grok Build".into(),
        "pi" => "Pi".into(),
        "omp" => "Oh My Pi".into(),
        other => other.into(),
    }
}

/// A binary name or path rather than a sentence.
fn is_program_name(text: &str) -> bool {
    (!text.is_empty() && !text.contains(' ')) || std::path::Path::new(text).is_absolute()
}

/// The JSON-RPC code that fits a typed problem better than the caller's text guess, if any.
pub(crate) fn code_for(problem: &Problem) -> Option<i32> {
    if problem.subject.as_deref() == Some(crate::read_gate::NOT_RESPONDING_SUBJECT) {
        return Some(codes::PROVIDER_UNAVAILABLE);
    }
    match problem.kind {
        ProblemKind::ToolMissing | ProblemKind::SignedOut => Some(codes::PROVIDER_UNAVAILABLE),
        ProblemKind::NotFound => Some(codes::NOT_FOUND),
        ProblemKind::Conflict => Some(codes::CONFLICT),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spawn(program: &str, kind: ErrorKind) -> anyhow::Error {
        anyhow::Error::new(SpawnError::new(program, std::io::Error::new(kind, "program not found")))
    }

    #[test]
    fn a_program_that_cannot_start_is_a_missing_tool_with_its_name() {
        let error = spawn("git", ErrorKind::NotFound).context("checkpoint");
        let problem = problem_from(&error);
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::ToolMissing, Some("git")));
        let action = problem.action.unwrap();
        assert_eq!((action.id.as_str(), action.label.as_str()), ("install_tool", "Install Git"));
        assert_eq!(action.params, Some(serde_json::json!({ "tool": "git" })));
        assert_eq!(problem.secondary.unwrap().id, "retry");
        // The cause survives every context around it.
        assert_eq!(problem.detail.as_deref(), Some("checkpoint: run git: program not found"));
        assert!(problem.retryable);
        // A full Windows path names the same tool.
        assert_eq!(problem_from(&spawn(r"C:\Tools\Tailscale\tailscale.exe", ErrorKind::NotFound)).subject.as_deref(), Some("tailscale"));
    }

    #[test]
    fn a_missing_gh_keeps_its_own_copy_and_sign_in_is_signed_out() {
        let missing = problem_from(&spawn("gh", ErrorKind::NotFound));
        assert_eq!((missing.kind, missing.subject.as_deref()), (ProblemKind::ToolMissing, Some("gh")));
        assert_eq!(missing.action.unwrap().label, "Install GitHub CLI");
        // `friendly` reads the same type.
        let (message, problem) = crate::github::friendly_problem(spawn("gh", ErrorKind::NotFound).context("github.pr.list"));
        assert!(message.starts_with(crate::github::GH_MISSING), "{message}");
        assert_eq!(problem.unwrap().kind, ProblemKind::ToolMissing);

        let signed_out = problem_from(&anyhow::anyhow!("gh pr list: To get started with GitHub CLI, please run:  gh auth login"));
        assert_eq!((signed_out.kind, signed_out.subject.as_deref()), (ProblemKind::SignedOut, Some("gh")));
        assert_eq!(signed_out.action.unwrap().id, "sign_in");
    }

    #[test]
    fn permission_denied_is_permission() {
        let problem = problem_from(&spawn("git", ErrorKind::PermissionDenied));
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Permission, Some("git")));
        let io = anyhow::Error::new(std::io::Error::from(ErrorKind::PermissionDenied)).context("write C:\\work\\a.txt");
        assert_eq!(problem_from(&io).kind, ProblemKind::Permission);
    }

    #[test]
    fn harness_errors_are_typed() {
        let missing = problem_from(&anyhow::Error::new(DriverError::BinaryNotFound("claude".into())));
        assert_eq!((missing.kind, missing.subject.as_deref()), (ProblemKind::ToolMissing, Some("claude")));
        assert_eq!(missing.action.unwrap().label, "Install Claude Code");
        let sentence = problem_from(&anyhow::Error::new(DriverError::BinaryNotFound(
            "Cursor’s SDK installs with npm, which comes with Node.js.".into(),
        )));
        assert_eq!((sentence.kind, sentence.subject), (ProblemKind::ToolMissing, None));
        let old = DriverError::VersionTooOld { found: "1.0".into(), required: "2.0".into() };
        assert_eq!(problem_from(&anyhow::Error::new(old)).kind, ProblemKind::UpdateNeeded);
    }

    #[test]
    fn a_file_that_never_answers_is_named_and_retryable() {
        let error = anyhow::Error::new(crate::read_gate::FileNotResponding { name: "notes.md".into() }).context("files.read");
        let problem = problem_from(&error);
        assert_eq!(problem.subject.as_deref(), Some(crate::read_gate::NOT_RESPONDING_SUBJECT));
        assert_eq!(problem.title.as_deref(), Some("notes.md isn't responding"));
        assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("stalled mount")));
        assert_eq!(problem.action.as_ref().unwrap().id, "retry");
        assert!(problem.retryable);
        assert_eq!(code_for(&problem), Some(codes::PROVIDER_UNAVAILABLE));
    }

    #[test]
    fn an_offline_machine_is_offline() {
        let problem = problem_from(&anyhow::Error::new(CallFailure::Offline("SatyaMas is offline".into())));
        assert_eq!(problem.kind, ProblemKind::Offline);
        assert_eq!(problem.action.unwrap().id, "retry");
        assert_eq!(problem.secondary.unwrap().id, "open_machines");
    }

    #[test]
    fn store_errors_keep_their_meaning() {
        assert_eq!(problem_from(&anyhow::Error::new(koko_store::NoteError::Conflict)).kind, ProblemKind::Conflict);
        assert_eq!(problem_from(&anyhow::Error::new(koko_store::TaskError::NotFound("task"))).kind, ProblemKind::NotFound);
        assert_eq!(problem_from(&anyhow::Error::new(koko_store::TaskError::Invalid("title".into()))).kind, ProblemKind::InvalidInput);
    }

    #[test]
    fn a_subagent_refusal_names_the_parent_thread() {
        let parent_id = uuid::Uuid::now_v7();
        let error = anyhow::Error::new(crate::orchestrator::subagents::SubagentThreadRefused {
            title: "Explore the parser".into(),
            parent_thread_id: Some(parent_id),
            parent_title: Some("Fix the build".into()),
        });
        let problem = problem_from(&error);
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::InvalidInput, Some("subagent_thread")));
        assert_eq!(problem.title.as_deref(), Some("This thread is read-only"));
        assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("\"Fix the build\"")), "{problem:?}");
        assert!(!problem.retryable);
        // Without a parent title the id still routes the sender.
        let unnamed = anyhow::Error::new(crate::orchestrator::subagents::SubagentThreadRefused {
            title: "Explore the parser".into(),
            parent_thread_id: Some(parent_id),
            parent_title: None,
        });
        assert!(problem_from(&unnamed).hint.as_deref().is_some_and(|hint| hint.contains(&parent_id.to_string())));
    }

    #[test]
    fn a_stale_archive_refusal_is_a_distinct_conflict() {
        let error = anyhow::Error::new(crate::orchestrator::ArchiveNewActivity { seen_last_seq: 7 });
        let problem = problem_from(&error);
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Conflict, Some("archive_new_activity")));
        assert_eq!(code_for(&problem), Some(codes::CONFLICT));
        assert!(!problem.retryable, "the same call names the stale row; the client refreshes instead");
    }

    #[test]
    fn a_named_steer_refusal_is_a_distinct_conflict() {
        let error = anyhow::Error::new(crate::orchestrator::SteerTurnEnded { expected_turn_id: uuid::Uuid::now_v7() });
        let problem = problem_from(&error);
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Conflict, Some("steer_turn_ended")));
        assert_eq!(code_for(&problem), Some(codes::CONFLICT));
        assert!(!problem.retryable, "the client requeues in order; the same steer never retries");
    }

    #[test]
    fn invalid_params_are_invalid_input() {
        let error = RpcError::invalid_params("missing field `thread_id`").ensure_problem();
        assert_eq!(error.problem().unwrap().kind, ProblemKind::InvalidInput);
    }

    #[test]
    fn anything_else_is_internal_with_the_whole_chain() {
        let error = anyhow::anyhow!("database is locked").context("save thread").context("threads.rename");
        let problem = problem_from(&error);
        assert_eq!(problem.kind, ProblemKind::Internal);
        assert_eq!(problem.detail.as_deref(), Some("threads.rename: save thread: database is locked"));
        let rpc = rpc_error(codes::INTERNAL_ERROR, &error);
        assert_eq!(rpc.message, "threads.rename: save thread: database is locked");
        assert_eq!(rpc.problem().unwrap().kind, ProblemKind::Internal);
    }

    #[test]
    fn a_missing_tool_reads_as_words_for_old_clients() {
        let rpc = rpc_error(codes::INVALID_PARAMS, &spawn("git", ErrorKind::NotFound));
        assert_eq!(
            rpc.message,
            "Git isn't installed on this computer, or Koko can't find it. Install it, then try again. (run git: program not found)"
        );
    }
}
