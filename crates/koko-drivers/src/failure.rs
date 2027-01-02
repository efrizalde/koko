//! What a failed turn means for the person using it.
//!
//! Every harness reports its failures as text in its own words ("Invalid API key · Please run /login",
//! "You've hit your usage limit", `ECONNREFUSED`). `classify` reads that text for the harness that wrote it
//! and returns the `Problem` clients show, or `None` when it is nothing Koko can name; the raw text stays
//! in `TurnFailed::error` and in the problem's `detail`. Clients write the words from `kind` and `subject`;
//! `title` and `hint` are only a fallback.
//!
//! Subjects: a harness's short tool name (`claude`, `codex`, `cursor`, ...) for a signed-out, missing or
//! outdated agent, `rate_limit` for a usage limit, `network` for a connection that failed and
//! `request_too_large` for a request the provider refused for its size, `network_edge` for a temporary
//! network-edge challenge that refused a healthy request, `image_rejected` for a request refused because
//! an image in it could not be read, `tool_call_rejected` for a request refused because one tool
//! call in its history is malformed or unpaired, and `outcome_unknown` for a message that reached
//! the provider process but whose acknowledgement never arrived, so it may already have run.

use koko_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use koko_protocol::{DelegationTerminalReason, ProviderKind};
use serde_json::json;

use crate::DriverError;

/// The short name clients and `problem.rs` use for a harness (a problem's `subject` and `provider` param).
pub fn tool_name(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::ClaudeCode => "claude",
        ProviderKind::Codex => "codex",
        ProviderKind::Opencode => "opencode",
        ProviderKind::Pi => "pi",
        ProviderKind::Omp => "omp",
        ProviderKind::Cursor => "cursor",
        ProviderKind::Antigravity => "antigravity",
        ProviderKind::GrokBuild => "grok",
        ProviderKind::Muse => "muse",
        ProviderKind::Acp => "acp",
    }
}

/// How people name a harness.
pub fn label(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::ClaudeCode => "Claude Code",
        ProviderKind::Codex => "Codex",
        ProviderKind::Opencode => "OpenCode",
        ProviderKind::Pi => "Pi",
        ProviderKind::Omp => "Oh My Pi",
        ProviderKind::Cursor => "Cursor",
        ProviderKind::Antigravity => "Antigravity",
        ProviderKind::GrokBuild => "Grok Build",
        ProviderKind::Muse => "Muse Code",
        ProviderKind::Acp => "ACP agent",
    }
}

/// The problem a failed turn of `kind` with this `text` is, or `None` when Koko can't tell.
pub fn classify(kind: ProviderKind, text: &str) -> Option<Problem> {
    classify_at(kind, text, chrono::Utc::now())
}

pub(crate) fn classify_at(kind: ProviderKind, text: &str, now: chrono::DateTime<chrono::Utc>) -> Option<Problem> {
    // A signal stopped the process: that is the cause, whatever its last stderr lines say.
    if let Some(signal) = stopped_by_signal(kind, text) {
        return Some(signal_problem(kind, signal, text));
    }
    let lower = text.to_ascii_lowercase();
    // A temporary network-edge challenge (403 plus a challenge-page marker)
    // is not a sign-in failure, whatever auth label the harness put on it.
    if is_network_edge_block(text) {
        return Some(network_edge_problem(kind, text));
    }
    if signed_out(kind, text, &lower) {
        return Some(signed_out_problem(kind, text));
    }
    if is_request_too_large(text) {
        return Some(request_too_large_problem(text));
    }
    if is_image_rejected(text) {
        return Some(image_rejected_problem(text));
    }
    if !rejected_tool_call_ids(text).is_empty() {
        return Some(tool_call_rejected_problem(text));
    }
    if rate_limited(&lower) {
        return Some(rate_limited_problem_at(kind, text, now));
    }
    if is_model_catalog_failure(text) {
        return Some(model_catalog_problem(kind, text));
    }
    if unreachable(kind, &lower) {
        return Some(network_problem(kind, text));
    }
    None
}

/// The named terminal reason a delegated child's failure is, when Koko can
/// name it: its model could not be used, or its quota ran out. `None` for
/// every other failure, so a receipt never claims a reason it does not know.
/// A bare "unavailable" is a transport word, not a model one, and a sign-in
/// failure is neither.
pub fn terminal_reason(kind: ProviderKind, text: &str) -> Option<DelegationTerminalReason> {
    let lower = text.to_ascii_lowercase();
    // The catalog shapes count too: Koko already names them model-not-found
    // on the child thread, so its receipt must not call them generic.
    if model_unavailable(&lower) || is_model_catalog_failure(text) {
        return Some(DelegationTerminalReason::ModelUnavailable);
    }
    if rate_limited(&lower) && !signed_out(kind, text, &lower) {
        return Some(DelegationTerminalReason::QuotaExhausted);
    }
    None
}

/// The named terminal reason a classified [`Problem`] is, when it is one.
/// Some harnesses name the cause only in structured fields (a Codex
/// `usageLimitExceeded` code over a generic "Request failed"), so the
/// problem the turn recorded knows more than its failure text.
pub fn terminal_reason_for_problem(problem: &Problem) -> Option<DelegationTerminalReason> {
    if problem.subject.as_deref() == Some("rate_limit") {
        return Some(DelegationTerminalReason::QuotaExhausted);
    }
    if problem.action.as_ref().is_some_and(|action| action.id == "choose_model") {
        return Some(DelegationTerminalReason::ModelUnavailable);
    }
    None
}

fn model_unavailable(lower: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "model not found",
        "model_not_found",
        "unknown model",
        "invalid model",
        "no such model",
        "model does not exist",
        "model doesn't exist",
        "model unavailable",
        "model is unavailable",
        "model not available",
        "model is not available",
        "unsupported model",
        "model not supported",
        "model is not supported",
        "no access to model",
        "does not have access to model",
        "do not have access to model",
        "doesn't have access to model",
        "don't have access to model",
        "not authorized to use model",
        "model access denied",
    ];
    NEEDLES.iter().any(|needle| lower.contains(needle))
}

/// What Codex's `codexErrorInfo` says about a failure, before its message text:
/// `Some(problem)` when it names one, `Some(None)` when it names a failure that
/// is none of these (a too-long context, a refused request), so its wording
/// must not be read as one, and `None` when it says nothing (`other`, absent).
fn codex_info_problem(info: &serde_json::Value, text: &str) -> Option<Option<Problem>> {
    let code = match info {
        serde_json::Value::String(code) => code.as_str(),
        serde_json::Value::Object(map) => map.keys().next()?.as_str(),
        _ => return None,
    };
    let status = info.get(code).and_then(|detail| detail.get("httpStatusCode")).and_then(serde_json::Value::as_u64);
    let kind = ProviderKind::Codex;
    Some(match (code, status) {
        ("other", _) => return None,
        ("unauthorized", _) | (_, Some(401)) => Some(signed_out_problem(kind, text)),
        (_, Some(413)) => Some(request_too_large_problem(text)),
        ("usageLimitExceeded" | "rateLimitExceeded", _) | (_, Some(429)) => Some(rate_limited_problem(kind, text)),
        (
            "httpConnectionFailed"
            | "responseStreamConnectionFailed"
            | "responseStreamDisconnected"
            | "responseTooManyFailedAttempts"
            | "serverOverloaded"
            | "internalServerError",
            _,
        ) => Some(network_problem(kind, text)),
        _ => None,
    })
}

/// The problem a failed Codex turn is: its `codexErrorInfo` first, then its text.
pub fn classify_codex(info: Option<&serde_json::Value>, text: &str) -> Option<Problem> {
    // The edge shape in the text wins over an `unauthorized` info code: the
    // login is fine and the block is temporary.
    if is_network_edge_block(text) {
        return Some(network_edge_problem(ProviderKind::Codex, text));
    }
    match info.and_then(|info| codex_info_problem(info, text)) {
        Some(named) => named,
        None => classify(ProviderKind::Codex, text),
    }
}

/// A Codex turn that said it would retry and then never resumed. A retry is
/// for a connection or service failure, so without a better reading it is one.
pub fn codex_stalled_retry(info: Option<&serde_json::Value>, text: &str) -> Problem {
    classify_codex(info, text).unwrap_or_else(|| network_problem(ProviderKind::Codex, text))
}

/// `Problem.subject` of a dispatch whose outcome cannot be known: the
/// message was written to the provider process, then no acknowledgement
/// arrived (a timeout, or the process exited). It may already have run, so
/// clients offer no one-click retry and Koko never resends it by itself.
pub const OUTCOME_UNKNOWN_SUBJECT: &str = "outcome_unknown";

/// The problem a message with an unknown outcome is. Not retryable and with
/// no retry action: sending the same message again, attachments included,
/// could run it twice. The words tell the person to check first, then send
/// a follow-up about what is left.
pub fn outcome_unknown_problem(kind: ProviderKind, detail: &str) -> Problem {
    // A SIGKILL nobody asked for is most often the system running out of
    // memory; that guidance stays, ahead of the check-first words.
    let memory = if detail.contains("stopped by SIGKILL") {
        "The system stopped it, often because the computer ran low on memory. Close other apps if you can. "
    } else {
        ""
    };
    let mut problem = Problem::new(ProblemKind::Internal, detail).with_subject(OUTCOME_UNKNOWN_SUBJECT).with_copy(
        format!("{} may have already run this message", label(kind)),
        format!(
            "{memory}Koko sent it but never heard back, so it may already have run, attachments included. Check the thread and your files before sending anything again. Send a follow-up about what is left."
        ),
    );
    problem.retryable = false;
    if detail.trim().is_empty() {
        problem.detail = None;
    }
    problem
}

/// Whether `problem` is a definite rejection: the provider refused the
/// request itself (signed out, a limit, a size or image refusal, a model it
/// cannot use, a network-edge block), so sending again after the fix cannot
/// duplicate a run the provider already accepted.
fn is_definite_rejection(problem: &Problem) -> bool {
    match problem.kind {
        ProblemKind::SignedOut | ProblemKind::Permission | ProblemKind::InvalidInput | ProblemKind::NotFound => true,
        ProblemKind::Offline => problem.subject.as_deref() == Some(NETWORK_EDGE_SUBJECT),
        _ => false,
    }
}

/// The problem a harness that stopped by itself is. `cause` is what it said
/// as it went (its stderr, an exit code): read for a known problem, else the
/// harness stopped. Either way `cause` is only the problem's details.
/// `lost_turn`: it stopped in the middle of the person's turn, which then
/// failed; otherwise nothing was lost and the next message starts it again.
/// A lost turn with no definite rejection in its cause is outcome unknown:
/// the message reached the process and may already have run.
pub fn exited_problem(kind: ProviderKind, cause: Option<&str>, lost_turn: bool) -> Problem {
    let cause = cause.map(str::trim).filter(|cause| !cause.is_empty());
    if let Some(problem) = cause.and_then(|cause| classify(kind, cause))
        && (!lost_turn || is_definite_rejection(&problem))
    {
        return problem;
    }
    if lost_turn {
        return outcome_unknown_problem(kind, cause.unwrap_or_default());
    }
    let name = label(kind);
    let (title, help) = match kind {
        // Antigravity runs one process per message, so it always "stops":
        // what matters is whether the answer was finished.
        ProviderKind::Antigravity => (
            "Antigravity reported an error as it finished".to_string(),
            "Its answer is complete. If it keeps happening, copy the details and report them.",
        ),
        _ => (
            format!("{name} stopped unexpectedly"),
            "Nothing was lost: your next message starts it again. If it keeps happening, copy the details and report them.",
        ),
    };
    let mut problem = Problem::new(ProblemKind::Internal, cause.unwrap_or_default()).with_subject(tool_name(kind)).with_copy(title, help);
    if cause.is_none() {
        problem.detail = None;
    }
    problem
}

/// The problem a `DriverError` that stopped a session means, when it has one.
pub fn classify_error(kind: ProviderKind, error: &DriverError) -> Option<Problem> {
    let detail = error.to_string();
    match error {
        DriverError::VersionTooOld { .. } => Some(update_needed_problem(kind, &detail)),
        DriverError::BinaryNotFound(name) if !name.contains(' ') => Some(
            Problem::new(ProblemKind::ToolMissing, detail)
                .with_subject(tool_name(kind))
                .with_copy(
                    format!("Install {}", label(kind)),
                    format!("{} isn't installed on this computer, or Koko can't find it. Install it, then try again.", label(kind)),
                )
                .with_action(
                    ProblemAction::new("install_tool", format!("Install {}", label(kind))).with_params(json!({ "tool": tool_name(kind) })),
                )
                .with_secondary(ProblemAction::retry("Check again")),
        ),
        DriverError::OutcomeUnknown(text) => Some(outcome_unknown_problem(kind, text)),
        DriverError::ProcessExited(text) | DriverError::Protocol(text) => classify(kind, text),
        DriverError::Unsupported(text) if is_model_catalog_failure(text) => Some(model_catalog_problem(kind, text)),
        DriverError::Other(error) => classify(kind, &format!("{error:#}")),
        DriverError::Problem { problem, .. } => Some((**problem).clone()),
        _ => None,
    }
}

/// The installed harness is too old for what Koko asks of it: update it.
pub fn update_needed_problem(kind: ProviderKind, detail: &str) -> Problem {
    Problem::new(ProblemKind::UpdateNeeded, detail)
        .with_subject(tool_name(kind))
        .with_copy(
            format!("Update {}", label(kind)),
            format!("The installed {} is older than Koko needs. Update it, then try again.", label(kind)),
        )
        .with_action(
            ProblemAction::new("update_agent", format!("Update {}", label(kind))).with_params(json!({ "provider": tool_name(kind) })),
        )
        .with_secondary(ProblemAction::retry("Check again"))
}

/// Whether `text` names a sign-in failure for `kind`.
pub fn is_signed_out(kind: ProviderKind, text: &str) -> bool {
    signed_out(kind, text, &text.to_ascii_lowercase())
}

/// Whether `text` is a provider refusing a request for its size (HTTP 413 and
/// its wordings), as after several large images entered the history. Only an
/// explicit size refusal counts: a too-long context is compaction's, a single
/// oversized image is the attachment's, and an unrelated "too large" or a bare
/// 413 in other words must not move a thread to a fresh session.
pub fn is_request_too_large(text: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "request_too_large",
        "request-too-large",
        "request too large",
        "request entity too large",
        "payload too large",
        "request body too large",
        "api error: 413",
        "status code 413",
        "status 413",
        "http 413",
        "error 413",
        "(413)",
        "413 payload",
        "413 request",
    ];
    let lower = text.to_ascii_lowercase();
    NEEDLES.iter().any(|needle| lower.contains(needle))
}

/// Whether `text` is a provider refusing a request because an image in it can't be read (#868): a corrupt,
/// empty or mislabelled image, which stays in the session's history and fails every later request the same
/// way. Only the providers' own wordings count, so an ordinary error that merely mentions an image does not.
pub fn is_image_rejected(text: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "could not process image",
        "unable to process image",
        "image cannot be empty",
        "image does not match the provided media type",
        "image exceeds 5 mb maximum",
        "image_parse_error",
        "invalid_image",
        "does not represent a valid image",
        "the image data you provided",
        "invalid image data",
        "unsupported image",
        "image format is not supported",
    ];
    let lower = text.to_ascii_lowercase();
    NEEDLES.iter().any(|needle| lower.contains(needle))
}

fn image_rejected_problem(detail: &str) -> Problem {
    Problem::new(ProblemKind::InvalidInput, detail).with_subject("image_rejected").with_copy(
        "The agent couldn't read an image in this thread",
        "Send a follow-up and Koko will continue this thread without resending the images it couldn't read.",
    )
}

/// The tool call ids a provider rejection in `text` names, in order, without
/// repeats. Only the providers' own wordings that identify a specific call
/// count, so recovery can remove exactly that call and nothing else: a
/// rejection that names no call (a bad input shape, a role order complaint)
/// returns empty and never triggers history surgery. The call stays in the
/// session's history, so resending that history is refused the same way
/// until the call is left out.
pub fn rejected_tool_call_ids(text: &str) -> Vec<String> {
    // Each needle ends where the named id starts; the first also names a
    // comma-separated list of ids.
    const NEEDLES: &[(&str, bool)] = &[
        // Anthropic: a `tool_use` block with no `tool_result` after it, or a
        // `tool_result` block whose `tool_use` is not in the previous message.
        ("`tool_use` ids were found without `tool_result` blocks immediately after:", true),
        ("unexpected `tool_use_id` found in `tool_result` blocks:", false),
        // OpenAI Responses: a function call output for a call the history lacks.
        ("no tool call found for function call output with call_id", false),
        ("no tool call found for tool call output with call_id", false),
        // A call id the history repeats or the provider cannot pair.
        ("duplicate function call id", false),
        ("duplicate tool call id", false),
        ("unknown tool call id", false),
        ("invalid tool call id", false),
    ];
    // An id, not the next word of a sentence: call ids carry a digit, an
    // underscore or a hyphen (`toolu_...`, `call_...`).
    let is_id = |token: &str| {
        token.len() >= 3
            && token.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            && token.bytes().any(|b| b.is_ascii_digit() || matches!(b, b'_' | b'-'))
    };
    let lower = text.to_ascii_lowercase();
    let mut ids: Vec<String> = Vec::new();
    for (needle, list) in NEEDLES {
        let mut offset = 0;
        while let Some(pos) = lower[offset..].find(needle) {
            let start = offset + pos + needle.len();
            offset = start;
            // The ids run to the end of the sentence, separated by commas,
            // spaces or the word "and". Prose after a single id is not an id.
            let tail = &text[start..];
            let tail = tail.split(['.', '\n', '"']).next().unwrap_or_default();
            for token in tail.split(|c: char| c == ',' || c.is_whitespace()) {
                let token = token.trim_matches(|c: char| matches!(c, '`' | '\'' | ':' | ';' | '(' | ')' | '[' | ']'));
                if token.eq_ignore_ascii_case("and") || token.is_empty() {
                    continue;
                }
                if !is_id(token) {
                    break;
                }
                if !ids.iter().any(|id| id == token) {
                    ids.push(token.to_string());
                }
                if !list {
                    break;
                }
            }
        }
    }
    ids
}

fn tool_call_rejected_problem(detail: &str) -> Problem {
    Problem::new(ProblemKind::InvalidInput, detail).with_subject("tool_call_rejected").with_copy(
        "The provider rejected a tool call in this thread",
        "Koko continues this thread on a new session without that tool call. Send a follow-up if it does not continue.",
    )
}

fn request_too_large_problem(detail: &str) -> Problem {
    Problem::new(ProblemKind::InvalidInput, detail).with_subject("request_too_large").with_copy(
        "The request was too large",
        "Send a follow-up and Koko will continue this thread without resending the oversized attachments.",
    )
}

/// `Problem.subject` of a temporary network-edge block; clients word it with
/// `describeTurnFailure` / `describeProblem`.
pub const NETWORK_EDGE_SUBJECT: &str = "network_edge";

/// Challenge-page markers a provider's network edge serves instead of the
/// API answer. Kept to page titles and challenge machinery, never generic
/// refusal words, so a genuine refusal is not retried as a challenge.
const CHALLENGE_MARKERS: &[&str] = &[
    "attention required",
    "just a moment",
    "checking your browser",
    "verify you are human",
    "are you a robot",
    "cf-chl",
    "cf_chl",
    "challenge-platform",
    "/cdn-cgi/challenge",
];

/// Words that name a real credential failure. Their presence keeps a text
/// out of the edge shape even beside a 403 and a marker, so a refused key
/// or a revoked token never takes the retry path.
const CREDENTIAL_FAILURES: &[&str] = &[
    "invalid api key",
    "oauth token revoked",
    "oauth token has expired",
    "invalid bearer",
    "please run /login",
    "not logged in",
    "not signed in",
];

fn has_status_403(lower: &str) -> bool {
    // A standalone 403: not part of a longer number (4030, 1403) or word.
    lower.match_indices("403").any(|(index, matched)| {
        let before_ok = index == 0 || !lower.as_bytes()[index - 1].is_ascii_alphanumeric();
        let after = index + matched.len();
        let after_ok = after >= lower.len() || !lower.as_bytes()[after].is_ascii_alphanumeric();
        before_ok && after_ok
    })
}

/// Whether `text` is a temporary network-edge block: an HTTP 403 carrying a
/// challenge-page marker, and no real credential failure. A bare 403, a
/// marker without the status, and a refused credential are all excluded.
pub fn is_network_edge_block(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    has_status_403(&lower)
        && CHALLENGE_MARKERS.iter().any(|marker| lower.contains(marker))
        && !CREDENTIAL_FAILURES.iter().any(|needle| lower.contains(needle))
}

/// Whether `text` is the Claude shape that retries in place: the edge block
/// above, reported under an authentication-failed label. The label is
/// required here (and only here), so an unlabelled 403 challenge is named
/// a temporary block but does not hold a turn open retrying.
pub fn is_network_edge_auth_failure(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    (lower.contains("authentication_failed") || lower.contains("authentication failed")) && is_network_edge_block(text)
}

/// A temporary network-edge block: the login is fine, sending a message
/// continues once the block clears. No sign-in action is offered.
pub fn network_edge_problem(kind: ProviderKind, detail: &str) -> Problem {
    Problem::new(ProblemKind::Offline, detail)
        .with_subject(NETWORK_EDGE_SUBJECT)
        .with_copy(
            format!("{} was temporarily blocked by the network", label(kind)),
            "This is a temporary network block, not a login problem: your login is fine. Send a message to continue.",
        )
        .with_action(ProblemAction::retry("Try again"))
}

fn signed_out(kind: ProviderKind, text: &str, lower: &str) -> bool {
    const COMMON: &[&str] = &[
        "please run /login",
        "run /login",
        "not logged in",
        "not signed in",
        "invalid api key",
        "authentication_failed",
        "authentication_error",
        "failed to authenticate",
        "oauth token revoked",
        "oauth token has expired",
        "invalid bearer token",
        "unauthorized (401)",
        "401 unauthorized",
        "api error: 401",
        "status code 401",
        "status 401",
        "http 401",
    ];
    if COMMON.iter().any(|needle| lower.contains(needle)) || crate::login_lend::is_login_failure(kind, text) {
        return true;
    }
    let extra: &[&str] = match kind {
        ProviderKind::Codex => &[
            "access token could not be refreshed",
            "sign in again",
            "log out and sign in",
            "missing bearer or basic authentication",
            "codex login",
        ],
        ProviderKind::Cursor => {
            &["authentication required", "not authenticated", "unauthenticated", "auth_required", "agent login", "please log in"]
        }
        ProviderKind::GrokBuild => &["authentication required", "grok login", "login required", "unauthenticated", "not authenticated"],
        ProviderKind::Muse => &["muse login", "authrequired", "authentication required", "unauthenticated", "not authenticated"],
        ProviderKind::Acp => {
            &["authentication required", "auth_required", "login required", "unauthenticated", "not authenticated", "api key"]
        }
        ProviderKind::Opencode => &["providerautherror", "provider.auth", "unauthorized", "no api key", "authentication required"],
        ProviderKind::Pi | ProviderKind::Omp => &["no api key", "authentication required", "/login"],
        ProviderKind::Antigravity => &[
            "authentication required",
            "authentication failed",
            "waiting for authentication",
            "not authenticated",
            "unauthenticated",
            "please sign in",
            "isn't signed in",
            "login required",
            "sign in required",
            "sign-in required",
            "invalid_grant",
            "error 401",
            "(code 401)",
        ],
        ProviderKind::ClaudeCode => &["authentication required"],
    };
    extra.iter().any(|needle| lower.contains(needle))
}

fn rate_limited(lower: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "rate limit",
        "rate_limit",
        "ratelimit",
        "usage limit",
        "hit your limit",
        "limit reached",
        "too many requests",
        "quota",
        "credit balance is too low",
        "resource_exhausted",
        "api error: 429",
        "status 429",
        "http 429",
        "error 429",
        "(429)",
    ];
    NEEDLES.iter().any(|needle| lower.contains(needle))
}

fn unreachable(kind: ProviderKind, lower: &str) -> bool {
    const COMMON: &[&str] = &[
        "econnrefused",
        "econnreset",
        "enotfound",
        "etimedout",
        "eai_again",
        "getaddrinfo",
        "dns error",
        "could not resolve host",
        "connection refused",
        "connection reset",
        "connection closed before",
        "network error",
        "network is unreachable",
        "fetch failed",
        "error sending request",
        "stream disconnected",
        "unable to connect",
        "failed to connect",
        "timed out",
        "overloaded",
        "service unavailable",
        "bad gateway",
        "api error: 5",
    ];
    if COMMON.iter().any(|needle| lower.contains(needle)) {
        return true;
    }
    kind == ProviderKind::Cursor && cursor_transport_unreachable(lower)
}

fn cursor_transport_unreachable(lower: &str) -> bool {
    const CURSOR: &[&str] = &[
        "connecterror: [unavailable]",
        "connecterror: [aborted]",
        "connecterror: [deadline_exceeded]",
        "something went wrong communicating with the server",
    ];
    if CURSOR.iter().any(|needle| lower.contains(needle)) {
        return true;
    }
    // Match `cursor/stream.rs`: Cursor's RetriableError is a transport failure except for `[internal]`.
    lower.match_indices("retriableerror:").any(|(idx, matched)| {
        let rest = lower[idx + matched.len()..].trim_start();
        !rest.is_empty() && !rest.starts_with("[internal]")
    })
}

/// Whether `text` says the harness could not use the selected model because
/// its model catalog is broken or stale, or the model is not in it: a
/// model-not-found failure. A process that started on such a catalog keeps
/// failing the same way, so the daemon treats this as transient, rebuilds the
/// process a bounded number of times, and only then surfaces
/// [`model_catalog_problem`], which also covers a genuinely unknown model.
/// A missing file, conversation or session is not this.
pub fn is_model_catalog_failure(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const NEEDLES: &[&str] = &[
        "model not found",
        "model_not_found",
        "unknown model",
        "no such model",
        "invalid model",
        "model does not exist",
        "model doesn't exist",
        "model is not available in",
        "not a valid model",
    ];
    if NEEDLES.iter().any(|needle| lower.contains(needle)) {
        return true;
    }
    // `model: <name>` inside a not-found error (an API's 404 for the model),
    // and a catalog the harness itself calls invalid or stale.
    if lower.contains("model")
        && (lower.contains("not_found_error")
            || lower.contains("not found")
            || lower.contains("does not exist")
            || lower.contains("doesn't exist"))
    {
        return true;
    }
    (lower.contains("model catalog") || lower.contains("model catalogue"))
        && ["invalid", "stale", "outdated", "expired", "unavailable", "not found"].iter().any(|needle| lower.contains(needle))
}

/// The problem a model-not-found failure is once rebuilding did not fix it:
/// choose another model, or send again, which starts a fresh process rather
/// than reusing the one whose catalog failed.
pub fn model_catalog_problem(kind: ProviderKind, detail: &str) -> Problem {
    Problem::new(ProblemKind::NotFound, detail)
        .with_subject(tool_name(kind))
        .with_copy(
            format!("{} couldn't use this model", label(kind)),
            "Choose another model, then send your message again. Sending again starts a fresh process.",
        )
        .with_action(ProblemAction::new("choose_model", "Choose another model").with_params(json!({ "provider": tool_name(kind) })))
}

pub(crate) fn signed_out_problem(kind: ProviderKind, detail: &str) -> Problem {
    let (tool, label) = (tool_name(kind), label(kind));
    let params = json!({ "provider": tool });
    Problem::new(ProblemKind::SignedOut, detail)
        .with_subject(tool)
        .with_copy(format!("{label} is signed out"), "Sign in, then send your message again.")
        .with_action(ProblemAction::new("sign_in", "Sign in").with_params(params.clone()))
        .with_secondary(ProblemAction::new("use_another_account", "Use another account").with_params(params))
}

/// A usage limit is the account being refused for now, not a fault: `permission`, subject `rate_limit`.
pub(crate) fn rate_limited_problem(kind: ProviderKind, detail: &str) -> Problem {
    rate_limited_problem_at(kind, detail, chrono::Utc::now())
}

fn rate_limited_problem_at(kind: ProviderKind, detail: &str, now: chrono::DateTime<chrono::Utc>) -> Problem {
    // Antigravity's quota fields; ACP agents built on Google's or similar APIs report the same ones.
    let hint = if matches!(kind, ProviderKind::Antigravity | ProviderKind::Acp)
        && let Some(reset_at) = parse_antigravity_quota_reset(detail, now)
        && let Some(sentence) = format_quota_reset_sentence(reset_at, now)
    {
        format!("{sentence} Switch to another account or model, or send your message again then.")
    } else {
        "Wait for the limit to reset, or switch to another account or model, then send your message again.".to_string()
    };
    Problem::new(ProblemKind::Permission, detail)
        .with_subject("rate_limit")
        .with_copy(format!("{} reached its usage limit", label(kind)), hint)
}

/// Extract a quota reset timestamp from Antigravity's error payload (`quotaResetTimeStamp`,
/// `quotaResetDelay`, or `retryDelay`), falling back when a timestamp does not parse.
pub(crate) fn parse_antigravity_quota_reset(text: &str, now: chrono::DateTime<chrono::Utc>) -> Option<chrono::DateTime<chrono::Utc>> {
    if let Some(raw) = labeled_token(text, "quotaResetTimeStamp:")
        && let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(raw)
    {
        return Some(parsed.with_timezone(&chrono::Utc));
    }
    let delay = labeled_token(text, "quotaResetDelay:").or_else(|| labeled_token(text, "retryDelay:"))?;
    let delay_ms = parse_go_duration_ms(delay)?;
    (delay_ms > 0).then(|| now + chrono::Duration::milliseconds(delay_ms))
}

fn labeled_token<'a>(text: &'a str, label: &str) -> Option<&'a str> {
    let bytes = text.as_bytes();
    let mut offset = 0;
    while let Some(pos) = text[offset..].find(label) {
        let start = offset + pos;
        let boundary_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric() && bytes[start - 1] != b'_';
        offset = start + label.len();
        if !boundary_ok {
            continue;
        }
        let rest = &text[offset..];
        let end = rest.find(|c: char| c.is_whitespace() || c == ']').unwrap_or(rest.len());
        let token = &rest[..end];
        if !token.is_empty() {
            return Some(token);
        }
    }
    None
}

/// Parse a Go duration string such as `3600s`, `1h30m`, `500ms`, or `42.5s` into milliseconds.
fn parse_go_duration_ms(text: &str) -> Option<i64> {
    let mut rest = text;
    let mut total_ms = 0.0f64;
    let mut parts = 0usize;
    while !rest.is_empty() {
        let num_end = rest.bytes().take_while(|b| b.is_ascii_digit() || *b == b'.').count();
        if num_end == 0 {
            return None;
        }
        let amount: f64 = rest[..num_end].parse().ok()?;
        if !amount.is_finite() || amount < 0.0 {
            return None;
        }
        rest = &rest[num_end..];
        let (unit_len, scale_ms) = if rest.starts_with("ns") {
            (2, 1e-6)
        } else if rest.starts_with("us") {
            (2, 1e-3)
        } else if rest.starts_with("µs") {
            ("µs".len(), 1e-3)
        } else if rest.starts_with("μs") {
            ("μs".len(), 1e-3)
        } else if rest.starts_with("ms") {
            (2, 1.0)
        } else if rest.starts_with('s') {
            (1, 1_000.0)
        } else if rest.starts_with('m') {
            (1, 60_000.0)
        } else if rest.starts_with('h') {
            (1, 3_600_000.0)
        } else {
            return None;
        };
        total_ms += amount * scale_ms;
        rest = &rest[unit_len..];
        parts += 1;
    }
    (parts > 0 && total_ms.is_finite() && total_ms > 0.0).then_some(total_ms.round() as i64)
}

fn format_quota_reset_sentence(reset_at: chrono::DateTime<chrono::Utc>, now: chrono::DateTime<chrono::Utc>) -> Option<String> {
    if reset_at <= now {
        return None;
    }
    let fmt = if reset_at.timestamp().rem_euclid(60) == 0 { "%Y-%m-%d %H:%M UTC" } else { "%Y-%m-%d %H:%M:%S UTC" };
    Some(format!("Your limit resets at {}.", reset_at.format(fmt)))
}

/// The harness started but never answered, so Koko stopped it. Nothing is wrong with the account; sending
/// again starts a new process. Clients word it as the harness stopping before it could answer.
pub fn stalled_start_problem(kind: ProviderKind, detail: &str) -> Problem {
    Problem::new(ProblemKind::Internal, detail)
        .with_subject(tool_name(kind))
        .with_copy(format!("{} didn't start", label(kind)), "It never answered, so Koko stopped it. Send your message again.")
        .with_action(ProblemAction::retry("Try again"))
}

/// Whether an exit is an external `SIGTERM` (#1083): the signal itself, as
/// a driver's exit text names it, or exit code 143 (128 + 15) where the
/// platform reports no signal. A stop Koko requested never reaches here as
/// either: its driver reports no error and no code. `SIGKILL` and crash
/// signals are not this; they keep their problem.
pub fn is_external_sigterm_exit(kind: ProviderKind, code: Option<i32>, error: Option<&str>) -> bool {
    code == Some(143) || error.is_some_and(|error| stopped_by_signal(kind, error) == Some("SIGTERM"))
}

/// The signal named by a driver's exit text ("Claude Code was stopped by SIGKILL", see `claude::exit_error`).
fn stopped_by_signal(kind: ProviderKind, text: &str) -> Option<&str> {
    let rest = text.trim_start().strip_prefix(label(kind))?.strip_prefix(" was stopped by ")?;
    let signal = rest.split(|c: char| c.is_whitespace()).next().filter(|signal| !signal.is_empty())?;
    (signal.starts_with("SIG") || signal == "signal").then_some(signal)
}

/// Something outside Koko stopped the harness. A `SIGKILL` nobody asked for is most often the system
/// running out of memory; the conversation is saved either way, so sending again resumes it.
fn signal_problem(kind: ProviderKind, signal: &str, detail: &str) -> Problem {
    let hint = if signal == "SIGKILL" {
        "The system stopped it, often because the computer ran low on memory. Close other apps if you can, then send your message again."
    } else {
        "It stopped unexpectedly. Your conversation is saved; send your message again."
    };
    Problem::new(ProblemKind::Internal, detail)
        .with_subject(tool_name(kind))
        .with_copy(format!("{} stopped unexpectedly", label(kind)), hint)
        .with_action(ProblemAction::retry("Try again"))
}

fn network_problem(kind: ProviderKind, detail: &str) -> Problem {
    Problem::new(ProblemKind::Offline, detail)
        .with_subject("network")
        .with_copy(format!("Couldn't reach {}", label(kind)), "Check the connection, then send your message again.")
        .with_action(ProblemAction::retry("Try again"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A signal exit is named for what stopped it, ahead of anything its stderr tail happens to say; the
    /// whole text stays behind Show details.
    #[test]
    fn a_signal_exit_is_an_internal_problem_with_its_stderr_as_detail() {
        let text = "Claude Code was stopped by SIGKILL\nrequest timed out after 401 retries";
        let problem = classify(ProviderKind::ClaudeCode, text).expect("a signal exit has a problem");
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Internal, Some("claude")));
        assert_eq!(problem.detail.as_deref(), Some(text));
        assert_eq!(problem.title.as_deref(), Some("Claude Code stopped unexpectedly"));
        assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("low on memory")), "{:?}", problem.hint);
        assert_eq!(problem.action.map(|action| action.id).as_deref(), Some("retry"));
        let segv = classify(ProviderKind::ClaudeCode, "Claude Code was stopped by SIGSEGV").unwrap();
        assert!(!segv.hint.as_deref().unwrap_or_default().contains("memory"));
        assert!(classify(ProviderKind::ClaudeCode, "Claude Code was stopped by signal 64").is_some());
        // Only the driver's own exit text, not a sentence that mentions a signal.
        assert_eq!(classify(ProviderKind::ClaudeCode, "the test was stopped by SIGKILL"), None);
        assert_eq!(classify(ProviderKind::Codex, "Claude Code was stopped by SIGKILL"), None);
    }

    /// An external SIGTERM, by signal or by its 143 exit code, is the one
    /// signal exit that is not a failure (#1083); every other signal is.
    #[test]
    fn an_external_sigterm_exit_is_named_by_signal_or_code_143_only() {
        let claude = ProviderKind::ClaudeCode;
        assert!(is_external_sigterm_exit(claude, None, Some("Claude Code was stopped by SIGTERM")));
        assert!(is_external_sigterm_exit(claude, None, Some("Claude Code was stopped by SIGTERM\nsuspending")));
        assert!(is_external_sigterm_exit(claude, Some(143), Some("exit code 143")));
        assert!(is_external_sigterm_exit(claude, Some(143), Some("some stderr tail")));
        assert!(is_external_sigterm_exit(claude, Some(143), None));
        // SIGKILL keeps its low-memory problem and crash signals theirs.
        assert!(!is_external_sigterm_exit(claude, None, Some("Claude Code was stopped by SIGKILL")));
        assert!(!is_external_sigterm_exit(claude, None, Some("Claude Code was stopped by SIGSEGV")));
        assert!(!is_external_sigterm_exit(claude, Some(137), Some("exit code 137")));
        assert!(!is_external_sigterm_exit(claude, Some(1), Some("exit code 1")));
        // A stop Koko requested reports neither code nor error, and another
        // harness's words do not name this one's exit.
        assert!(!is_external_sigterm_exit(claude, None, None));
        assert!(!is_external_sigterm_exit(ProviderKind::Codex, None, Some("Claude Code was stopped by SIGTERM")));
    }

    fn kind_of(provider: ProviderKind, text: &str) -> Option<(ProblemKind, Option<String>)> {
        classify(provider, text).map(|problem| (problem.kind, problem.subject))
    }
    fn signed_out(tool: &str) -> Option<(ProblemKind, Option<String>)> {
        Some((ProblemKind::SignedOut, Some(tool.into())))
    }

    #[test]
    fn claude_signed_out_texts() {
        for text in [
            "Invalid API key · Please run /login",
            "Failed to authenticate: OAuth token revoked. Please log in again",
            "API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"Invalid bearer token\"}}",
            "OAuth token has expired. Please run /login",
        ] {
            assert_eq!(kind_of(ProviderKind::ClaudeCode, text), signed_out("claude"), "{text}");
        }
    }

    #[test]
    fn codex_signed_out_texts() {
        for text in [
            "workspace routing discovery unauthorized (401)",
            "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
            "failed to refresh token: 401 Unauthorized",
        ] {
            assert_eq!(kind_of(ProviderKind::Codex, text), signed_out("codex"), "{text}");
        }
    }

    #[test]
    fn cursor_grok_opencode_pi_and_antigravity_signed_out_texts() {
        assert_eq!(kind_of(ProviderKind::Cursor, "Authentication required"), signed_out("cursor"));
        assert_eq!(kind_of(ProviderKind::Cursor, "[unauthenticated] Not logged in"), signed_out("cursor"));
        assert_eq!(kind_of(ProviderKind::GrokBuild, "Authentication required. Run `grok login`."), signed_out("grok"));
        assert_eq!(kind_of(ProviderKind::Opencode, "ProviderAuthError: Invalid API key"), signed_out("opencode"));
        assert_eq!(kind_of(ProviderKind::Opencode, "APIError: Unauthorized"), signed_out("opencode"));
        assert_eq!(kind_of(ProviderKind::Pi, "No API key found for anthropic"), signed_out("pi"));
        assert_eq!(
            kind_of(
                ProviderKind::Antigravity,
                "Antigravity isn't signed in. Sign in from Settings → Agents → Antigravity, then send your message again."
            ),
            signed_out("antigravity")
        );
        assert_eq!(kind_of(ProviderKind::Antigravity, "authentication failed: credentials missing"), signed_out("antigravity"));
    }

    #[test]
    fn signed_out_offers_sign_in_and_another_account() {
        let problem = classify(ProviderKind::ClaudeCode, "Invalid API key · Please run /login").unwrap();
        let primary = problem.action.unwrap();
        assert_eq!((primary.id.as_str(), primary.label.as_str()), ("sign_in", "Sign in"));
        assert_eq!(primary.params, Some(json!({ "provider": "claude" })));
        assert_eq!(problem.secondary.unwrap().label, "Use another account");
        assert!(problem.retryable);
        // The harness's own words stay as the detail.
        assert_eq!(problem.detail.as_deref(), Some("Invalid API key · Please run /login"));
    }

    #[test]
    fn rate_limits_are_permission_with_a_rate_limit_subject() {
        let limit = Some((ProblemKind::Permission, Some("rate_limit".to_string())));
        assert_eq!(kind_of(ProviderKind::ClaudeCode, "Claude AI usage limit reached|1767225600"), limit);
        assert_eq!(kind_of(ProviderKind::ClaudeCode, "API Error: 429 {\"error\":{\"type\":\"rate_limit_error\"}}"), limit);
        assert_eq!(kind_of(ProviderKind::Codex, "You've hit your usage limit. Upgrade to Pro or try again in 4 days."), limit);
        assert_eq!(kind_of(ProviderKind::Cursor, "[resource_exhausted] Rate limit exceeded"), limit);
        assert_eq!(kind_of(ProviderKind::Opencode, "APIError: 429 Too Many Requests"), limit);
        assert_eq!(kind_of(ProviderKind::GrokBuild, "Too many requests"), limit);
    }

    #[test]
    fn a_request_refused_for_an_unreadable_image_is_named_and_nothing_else_is() {
        let rejected = Some((ProblemKind::InvalidInput, Some("image_rejected".to_string())));
        for text in [
            "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Could not process image\"}}",
            "messages.3.content.1.image.source.base64: image cannot be empty",
            "messages.0.content.0.image.source.base64.data: Image does not match the provided media type image/png",
            "messages.0.content.0.image.source.base64: image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes",
            "unexpected status 400 Bad Request: {\"error\":{\"code\":\"invalid_image\",\"message\":\"Invalid image.\"}}",
            "{\"error\":{\"message\":\"The image data you provided does not represent a valid image.\",\"code\":\"image_parse_error\"}}",
        ] {
            assert_eq!(kind_of(ProviderKind::ClaudeCode, text), rejected, "{text}");
            assert!(is_image_rejected(text), "{text}");
        }
        for text in
            ["Read the image at ./shot.png", "connection reset by peer", "image generation is not available", "413 Payload Too Large"]
        {
            assert!(!is_image_rejected(text), "{text}");
        }
        let problem = classify(ProviderKind::Codex, "Could not process image").unwrap();
        assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("without resending the images")), "{problem:?}");
    }

    #[test]
    fn a_rejection_naming_a_tool_call_gives_its_id_and_nothing_else_does() {
        let rejected = Some((ProblemKind::InvalidInput, Some("tool_call_rejected".to_string())));
        for (text, ids) in [
            (
                "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"messages.2.content.0: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01ABC. Each `tool_use` block must have a corresponding `tool_result` block in the next message.\"}}",
                vec!["toolu_01ABC"],
            ),
            (
                "messages.1.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_02XYZ. Each `tool_result` block must have a corresponding `tool_use` block in the previous message.",
                vec!["toolu_02XYZ"],
            ),
            (
                "`tool_use` ids were found without `tool_result` blocks immediately after: toolu_a1, toolu_b2 and toolu_a1.",
                vec!["toolu_a1", "toolu_b2"],
            ),
            ("No tool call found for function call output with call_id call_9f8e.", vec!["call_9f8e"]),
            ("duplicate tool call id: call_9f8e in the history", vec!["call_9f8e"]),
        ] {
            assert_eq!(rejected_tool_call_ids(text), ids, "{text}");
            assert_eq!(kind_of(ProviderKind::ClaudeCode, text), rejected, "{text}");
        }
        // A rejection that names no call, and prose after the words, give no id:
        // recovery must never guess which call to remove.
        for text in [
            "messages.1.content.1.tool_use.input: Input should be a valid dictionary",
            "messages with role 'tool' must be a response to a preceding message with 'tool_calls'",
            "invalid tool call id was provided",
            "the tool call failed: connection reset by peer",
            "tool call schema was invalid",
        ] {
            assert_eq!(rejected_tool_call_ids(text), Vec::<String>::new(), "{text}");
            assert_ne!(kind_of(ProviderKind::ClaudeCode, text), rejected, "{text}");
        }
        let problem = classify(ProviderKind::Codex, "No tool call found for function call output with call_id call_9f8e.").unwrap();
        assert!(!problem.retryable, "resending the same history cannot work");
        assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("without that tool call")), "{problem:?}");
    }

    #[test]
    fn a_request_refused_for_its_size_is_named_and_nothing_else_is() {
        let too_large = Some((ProblemKind::InvalidInput, Some("request_too_large".to_string())));
        for text in [
            "API Error: 413 {\"error\":{\"type\":\"request_too_large\",\"message\":\"Request too large\"}}",
            "413 Payload Too Large",
            "Request entity too large",
            "request body too large",
            "provider exited before finishing the turn: HTTP 413",
        ] {
            assert_eq!(kind_of(ProviderKind::ClaudeCode, text), too_large, "{text}");
            assert!(is_request_too_large(text), "{text}");
        }
        // A too-long context, one oversized image and a bare 413 are not a size refusal of the request.
        for text in [
            "prompt is too long: 213462 tokens > 200000 maximum",
            "context window exceeded",
            "image exceeds the maximum size of 5 MB",
            "the file is too large to import",
            "test 413 passed",
            "exit code 4130",
        ] {
            assert!(!is_request_too_large(text), "{text}");
        }
        let problem = classify(ProviderKind::Codex, "413 Payload Too Large").unwrap();
        assert!(!problem.retryable, "sending the same request again cannot work");
        assert!(problem.action.is_none(), "no retry button resends the oversized request");
        let codex = classify_codex(Some(&json!({ "responseStreamConnectionFailed": { "httpStatusCode": 413 } })), "stream failed").unwrap();
        assert_eq!(codex.subject.as_deref(), Some("request_too_large"));
    }

    #[test]
    fn terminal_reasons_name_model_and_quota_endings_only() {
        use DelegationTerminalReason::{ModelUnavailable, QuotaExhausted};
        for text in [
            "API Error: 404 model not found: gpt-9",
            "Unknown model 'sonnet-9'. Check the model name.",
            "The model is unavailable for your account.",
            "invalid model identifier",
            "You do not have access to model opus-9.",
            // Catalog shapes Koko already names on the child thread.
            "The model `gpt-9` does not exist or you do not have access to it",
            "{\"type\":\"not_found_error\",\"message\":\"model: gpt-9\"}",
            "not a valid model: gpt-9",
            "model catalog is stale",
        ] {
            assert_eq!(terminal_reason(ProviderKind::Codex, text), Some(ModelUnavailable), "{text}");
        }
        for text in [
            "You've hit your usage limit for the 5-hour window.",
            "Error 429, Message: Quota exhausted for test model.",
            "rate limited",
            "credit balance is too low",
        ] {
            assert_eq!(terminal_reason(ProviderKind::ClaudeCode, text), Some(QuotaExhausted), "{text}");
        }
        // Transport and sign-in words are not a model or quota ending.
        for text in [
            "service unavailable",
            "Error: ConnectError: [unavailable] transport closed",
            "Invalid API key. Please run /login",
            "turn failed",
        ] {
            assert_eq!(terminal_reason(ProviderKind::ClaudeCode, text), None, "{text}");
        }
        // A classified problem knows more than generic failure text: a Codex
        // limit code and a model catalog card name the receipt reason.
        let quota = classify_codex(Some(&json!("usageLimitExceeded")), "Request failed").unwrap();
        assert_eq!(terminal_reason_for_problem(&quota), Some(QuotaExhausted));
        let model = model_catalog_problem(ProviderKind::Codex, "Request failed");
        assert_eq!(terminal_reason_for_problem(&model), Some(ModelUnavailable));
        let signed_out = classify(ProviderKind::ClaudeCode, "Invalid API key. Please run /login").unwrap();
        assert_eq!(terminal_reason_for_problem(&signed_out), None);
    }

    #[test]
    fn a_network_edge_challenge_is_a_temporary_block_not_a_sign_out() {
        let edge = Some((ProblemKind::Offline, Some("network_edge".to_string())));
        for text in [
            "authentication_failed: API Error: 403 Attention Required! | Cloudflare",
            "Failed to authenticate: 403 Just a moment...",
            "API Error: 403 {\"error\":\"checking your browser before accessing\"}",
            "unexpected status 403 Forbidden: verify you are human",
        ] {
            assert!(is_network_edge_block(text), "{text}");
            assert_eq!(kind_of(ProviderKind::ClaudeCode, text), edge, "{text}");
            assert_eq!(kind_of(ProviderKind::Codex, text), edge, "{text}");
        }
        // Only the auth-labelled shape retries a Claude turn in place.
        assert!(is_network_edge_auth_failure("authentication_failed: 403 Attention Required"));
        assert!(is_network_edge_auth_failure("Authentication failed (403): Just a moment"));
        assert!(!is_network_edge_auth_failure("API Error: 403 Attention Required"));
        // A bare 403, a marker without the status, a longer number, and a
        // real credential failure never take the edge path.
        for text in [
            "API Error: 403 Forbidden",
            "authentication_failed: Attention Required",
            "authentication_failed: 4030 Attention Required",
            "authentication_failed: 1403 Just a moment",
            "Invalid API key · Please run /login (403 Attention Required)",
            "Failed to authenticate: OAuth token revoked (403 Just a moment)",
            "OAuth token has expired. Please run /login",
        ] {
            assert!(!is_network_edge_block(text), "{text}");
            assert!(!is_network_edge_auth_failure(text), "{text}");
        }
        assert_eq!(kind_of(ProviderKind::ClaudeCode, "Invalid API key · Please run /login (403 Attention Required)"), signed_out("claude"));
        // Codex's info code does not turn the edge shape into a sign-out.
        let problem = classify_codex(Some(&json!("unauthorized")), "403 Attention Required").unwrap();
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Offline, Some("network_edge")));
        assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("login is fine")), "{problem:?}");
        assert_eq!(problem.action.map(|action| action.id).as_deref(), Some("retry"), "no sign-in action");
    }

    #[test]
    fn network_failures_are_offline() {
        let network = Some((ProblemKind::Offline, Some("network".to_string())));
        assert_eq!(kind_of(ProviderKind::ClaudeCode, "API Error: Unable to connect to API (ECONNREFUSED)"), network);
        assert_eq!(kind_of(ProviderKind::Codex, "stream disconnected before completion: error sending request for url"), network);
        assert_eq!(kind_of(ProviderKind::Cursor, "fetch failed: getaddrinfo ENOTFOUND api2.cursor.sh"), network);
        assert_eq!(kind_of(ProviderKind::Cursor, "Error: ConnectError: [unavailable] transport closed"), network);
        assert_eq!(kind_of(ProviderKind::Cursor, "Error: RetriableError: WritableIterable is closed"), network);
        assert_eq!(kind_of(ProviderKind::Cursor, "Something went wrong communicating with the server. Please try again."), network);
        assert_eq!(kind_of(ProviderKind::Opencode, "Request timed out"), network);
        assert_eq!(kind_of(ProviderKind::Antigravity, "dns error: could not resolve host"), network);
        let problem = classify(ProviderKind::Codex, "connection reset by peer").unwrap();
        assert_eq!(problem.action.unwrap().id, "retry");
    }

    #[test]
    fn what_koko_cannot_name_is_not_classified() {
        assert!(classify(ProviderKind::ClaudeCode, "claude: error_during_execution").is_none());
        assert!(classify(ProviderKind::Codex, "turn failed").is_none());
        assert!(classify(ProviderKind::Pi, "tool call schema was invalid").is_none());
        // Cursor transport patterns apply only to Cursor and exclude `[internal]`, matching `cursor/stream.rs`.
        assert!(classify(ProviderKind::Cursor, "Error: RetriableError: [internal] something else").is_none());
        assert!(classify(ProviderKind::Cursor, "Error: ConnectError: [internal] something else").is_none());
        assert!(classify(ProviderKind::ClaudeCode, "Error: RetriableError: WritableIterable is closed").is_none());
        assert!(classify(ProviderKind::Codex, "Error: ConnectError: [unavailable] transport closed").is_none());
        assert!(classify(ProviderKind::Opencode, "Something went wrong communicating with the server. Please try again.").is_none());
    }

    #[test]
    fn codex_error_info_comes_before_the_message_text() {
        let codex = |info: serde_json::Value, text: &str| {
            classify_codex(Some(&info), text).map(|problem| (problem.kind, problem.subject.unwrap_or_default()))
        };
        let limit = Some((ProblemKind::Permission, "rate_limit".to_string()));
        let offline = Some((ProblemKind::Offline, "network".to_string()));
        assert_eq!(codex(json!("unauthorized"), "Request failed"), Some((ProblemKind::SignedOut, "codex".to_string())));
        assert_eq!(codex(json!("usageLimitExceeded"), "Request failed"), limit);
        assert_eq!(codex(json!({ "responseTooManyFailedAttempts": { "httpStatusCode": 429 } }), "exceeded retry limit"), limit);
        assert_eq!(codex(json!({ "responseStreamConnectionFailed": { "httpStatusCode": 401 } }), "x").unwrap().0, ProblemKind::SignedOut);
        assert_eq!(codex(json!({ "httpConnectionFailed": { "httpStatusCode": null } }), "Request failed"), offline);
        // Codex names the failure, so wording that reads as a limit is not one.
        assert_eq!(codex(json!("contextWindowExceeded"), "Token limit reached"), None);
        assert_eq!(codex(json!("badRequest"), "quota field is invalid"), None);
        // `other` or no info: the text decides.
        assert_eq!(codex(json!("other"), "You've hit your usage limit."), limit);
        assert_eq!(classify_codex(None, "connection reset by peer").unwrap().kind, ProblemKind::Offline);
        assert!(classify_codex(None, "turn failed").is_none());
        assert_eq!(codex_stalled_retry(None, "Reconnecting... 5/5").kind, ProblemKind::Offline);
    }

    /// A process that exits mid-turn with no definite rejection in its cause
    /// may already have run the message: outcome unknown, no retry offered,
    /// attachments named. A definite rejection keeps its own problem.
    #[test]
    fn an_exit_mid_turn_is_outcome_unknown_unless_the_cause_is_a_definite_rejection() {
        let stderr = "Error loading config.toml: unknown variant `fast` for key model_reasoning_effort";
        let problem = exited_problem(ProviderKind::Codex, Some(stderr), true);
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Internal, Some(OUTCOME_UNKNOWN_SUBJECT)));
        assert_eq!(problem.title.as_deref(), Some("Codex may have already run this message"));
        assert!(!problem.title.unwrap().contains("config.toml"));
        assert_eq!(problem.detail.as_deref(), Some(stderr));
        assert!(!problem.retryable, "sending the same message again could run it twice");
        assert!(problem.action.is_none(), "no one-click retry");
        let hint = problem.hint.clone().unwrap();
        assert!(hint.contains("attachments included"), "{hint}");
        assert!(hint.contains("Check the thread and your files"), "{hint}");
        // A signal exit and a lost connection mid-turn are ambiguous too.
        for cause in ["Codex was stopped by SIGKILL", "connection reset by peer", "request timed out"] {
            let problem = exited_problem(ProviderKind::Codex, Some(cause), true);
            assert_eq!(problem.subject.as_deref(), Some(OUTCOME_UNKNOWN_SUBJECT), "{cause}");
            assert!(!problem.retryable, "{cause}");
        }
        // Definite rejections stay retryable after their fix.
        assert_eq!(exited_problem(ProviderKind::Codex, Some("Error: not logged in"), true).kind, ProblemKind::SignedOut);
        assert_eq!(exited_problem(ProviderKind::Codex, Some("You've hit your usage limit"), true).subject.as_deref(), Some("rate_limit"));
        assert_eq!(exited_problem(ProviderKind::Codex, Some("413 Payload Too Large"), true).subject.as_deref(), Some("request_too_large"));
        assert_eq!(exited_problem(ProviderKind::Codex, Some("  "), true).detail, None);
    }

    /// Between turns nothing was lost, so nobody is asked to send again; and
    /// Antigravity, which exits after every message, is told apart by whether
    /// it finished its answer.
    #[test]
    fn an_exit_is_worded_for_what_it_cost() {
        let between = exited_problem(ProviderKind::Codex, Some("Exit code 1"), false);
        assert_eq!(between.title.as_deref(), Some("Codex stopped unexpectedly"));
        assert!(between.hint.unwrap().starts_with("Nothing was lost"));
        let finished = exited_problem(ProviderKind::Antigravity, Some("Exit code 1"), false);
        assert_eq!(finished.title.as_deref(), Some("Antigravity reported an error as it finished"));
        assert!(finished.hint.unwrap().starts_with("Its answer is complete"));
        let lost = exited_problem(ProviderKind::Antigravity, None, true);
        assert_eq!(lost.title.as_deref(), Some("Antigravity may have already run this message"));
        assert_eq!(lost.subject.as_deref(), Some(OUTCOME_UNKNOWN_SUBJECT));
    }

    #[test]
    fn driver_errors_are_typed() {
        let old = DriverError::VersionTooOld { found: "1.0".into(), required: "2.0".into() };
        let problem = classify_error(ProviderKind::ClaudeCode, &old).unwrap();
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::UpdateNeeded, Some("claude")));
        assert_eq!(problem.action.unwrap().id, "update_agent");
        let missing = classify_error(ProviderKind::Codex, &DriverError::BinaryNotFound("codex".into())).unwrap();
        assert_eq!((missing.kind, missing.subject.as_deref()), (ProblemKind::ToolMissing, Some("codex")));
        assert_eq!(missing.action.unwrap().label, "Install Codex");
        let exited = DriverError::ProcessExited("Invalid API key · Please run /login".into());
        assert_eq!(classify_error(ProviderKind::ClaudeCode, &exited).unwrap().kind, ProblemKind::SignedOut);
        // Written but never acknowledged: outcome unknown, not retryable.
        let unknown = DriverError::OutcomeUnknown("turn/start was sent but Codex did not answer in time".into());
        let problem = classify_error(ProviderKind::Codex, &unknown).unwrap();
        assert_eq!(problem.subject.as_deref(), Some(OUTCOME_UNKNOWN_SUBJECT));
        assert!(!problem.retryable);
        assert!(problem.action.is_none());
        assert!(classify_error(ProviderKind::ClaudeCode, &DriverError::Unsupported("x".into())).is_none());
    }

    #[test]
    fn antigravity_sign_in_classifier_ignores_crashes_mentioning_auth_words() {
        // Real sign-in failures still classify as signed out.
        for real in [
            "Authentication required. Please visit the URL to log in:",
            "Waiting for authentication (timeout 60s)...",
            "authentication failed or timed out",
            "Error: Please sign in to view available models.",
            "UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
            "Error 401, Message: invalid token, Status: UNAUTHENTICATED",
        ] {
            assert_eq!(kind_of(ProviderKind::Antigravity, real), signed_out("antigravity"), "{real}");
        }
        // Crashes and unrelated errors mentioning oauth/login/credential/401 are NOT sign-in errors.
        for crash in [
            "panic: runtime error in oauth_client.go: nil pointer dereference",
            "Antigravity exited unexpectedly with code 139 while reading login.go",
            "failed to load credential cache: lock file busy",
            "upstream call crashed after 401ms",
            "authenticated session died with SIGSEGV",
        ] {
            assert!(classify(ProviderKind::Antigravity, crash).is_none(), "must not blame sign-in for: {crash}");
        }
    }

    #[test]
    fn antigravity_quota_reset_time_is_parsed_into_the_problem_hint() {
        let now: chrono::DateTime<chrono::Utc> = "2026-11-22T10:00:00Z".parse().unwrap();
        // Unparsable timestamp falls back to quotaResetDelay (which outranks retryDelay).
        let quota_error = "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]";
        let problem = classify_at(ProviderKind::Antigravity, quota_error, now).unwrap();
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Permission, Some("rate_limit")));
        assert!(problem.retryable);
        let hint = problem.hint.unwrap();
        assert!(hint.starts_with("Your limit resets at 2026-11-22 11:00 UTC."), "{hint}");
        assert!(!hint.contains("in 1 hour"), "stored hint must not freeze a relative phrase: {hint}");

        // Valid RFC3339 quotaResetTimeStamp is preferred.
        let stamped = "Error 429, Status: RESOURCE_EXHAUSTED, Details: [metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-22T12:30:00Z] reason:QUOTA_EXHAUSTED]";
        let stamped_hint = classify_at(ProviderKind::Antigravity, stamped, now).unwrap().hint.unwrap();
        assert!(stamped_hint.starts_with("Your limit resets at 2026-11-22 12:30 UTC."), "{stamped_hint}");

        // Plain rate limit falls back to retryDelay.
        let retry_only = "Error 429, Message: Resource has been exhausted, Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]";
        let retry_hint = classify_at(ProviderKind::Antigravity, retry_only, now).unwrap().hint.unwrap();
        assert!(retry_hint.starts_with("Your limit resets at 2026-11-22 10:00:42 UTC."), "{retry_hint}");

        // A reset time that has already passed is omitted.
        let past = "Error 429, Status: RESOURCE_EXHAUSTED, Details: [metadata:map[quotaResetTimeStamp:2026-11-22T09:59:00Z] reason:QUOTA_EXHAUSTED]";
        let past_hint = classify_at(ProviderKind::Antigravity, past, now).unwrap().hint.unwrap();
        assert!(!past_hint.contains("Your limit resets"), "past reset time must be omitted: {past_hint}");
        assert!(past_hint.starts_with("Wait for the limit to reset"), "{past_hint}");
    }
    #[test]
    fn model_catalog_failures_are_not_found_with_a_model_picker() {
        for text in [
            "model not found: gpt-example",
            "Error: Unknown model 'claude-example'",
            "The model `x` does not exist or you do not have access to it",
            "{\"type\":\"not_found_error\",\"message\":\"model: claude-example\"}",
            "invalid model catalog: refresh required",
            "model catalog is stale",
        ] {
            assert!(is_model_catalog_failure(text), "{text}");
            let problem = classify(ProviderKind::Codex, text).expect("a catalog problem");
            assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::NotFound, Some("codex")), "{text}");
            assert_eq!(problem.action.as_ref().map(|action| action.id.as_str()), Some("choose_model"), "{text}");
            assert!(!problem.retryable, "a genuinely unknown model reports honestly: {text}");
        }
        for text in ["file not found", "No conversation found with session ID: abc", "session not found", "turn failed"] {
            assert!(!is_model_catalog_failure(text), "{text}");
            assert!(classify(ProviderKind::Codex, text).is_none(), "{text}");
        }
    }
}
